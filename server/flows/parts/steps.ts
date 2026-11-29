import { pickUpFields, progressFields } from '../../trackers/assignment.js';
import { atLeastVersion, compareVersions, githubTagForCommit, pipelinePositionOf } from '../../deploy/ado.js';
import { ROLLOUT_GRACE_MS, deployments, releaseDecision } from '../../deploy/service.js';
import { runs } from '../../runs/manager.js';
import { ACTIVE, type Run } from '../../runs/run.js';
import { defaults, type RepoConfig, settings } from '../../settings.js';
import { errorMessage } from '../../util.js';
import {
  type CheckInfo,
  type PrRef,
  type PrState,
  actionsJobStep,
  commentsToAddress,
  copilotReviewPending,
  mergeBlockers,
  mergePr,
  parsePrUrl,
  prProgress,
  prState,
  resolveThread,
  threadsToFix,
  threadsToResolve,
} from '../github.js';
import {
  type Flow,
  type FlowStep,
  MAX_TEST_FIX_CYCLES,
  type StepKind,
  TERMINAL_STEPS,
  fixCycleSteps,
  isProcessTask,
  templateOf,
} from '../types.js';
import { type FindingDecision, acceptedHtml, fixTaskHtml, splitDecisions } from '../findings.js';
import type { TestFinding } from '../../engine/types.js';
import { FlowService } from "../service.js";
import { CHECKS_RERUN_GRACE_MS, MAX_FIX_ATTEMPTS, MAX_RESTARTS, autopilotPrompt } from "../service.js";

export async function advance(self: FlowService, f: Flow): Promise<void> {
    const before = JSON.stringify(f.steps);
    const step = f.steps.find((s) => !TERMINAL_STEPS.includes(s.status));
    if (!step) {
      f.status = 'done';
      self.log(f, 'All steps are done.');
      self.notify(f, 'flow', `${f.name}: flow done`, 'Every step of the flow is done.');
      self.save(f);
      return;
    }
    try {
      const was = step.status;
      if (step.status === 'pending') {
        step.startedAt = Date.now();
        step.status = 'running';
        step.error = undefined;
        self.log(f, `Started "${step.title}".`);
        if (!f.storyPickedUp) {
          f.storyPickedUp = true;
          await self.pickUp(f, f.story.id);
        }
        await self.bindProcessTask(f, step);
      }
      if (step.status !== 'failed' && step.status !== 'attention') {
        await self.handlers[step.kind](f, step);
      }
      if (was !== 'done' && step.status === 'done') {
        await self.onStepDone(f, step);
      }
    } catch (e) {
      step.status = 'attention';
      step.error = errorMessage(e);
    }
    if (step.status === 'attention' || step.status === 'failed') {
      f.status = 'attention';
      self.log(f, `"${step.title}" needs you: ${step.error ?? step.detail ?? ''}`, 'warn');
      self.notify(f, 'agentInput', `${f.name}: ${step.title} needs you`, step.error ?? step.detail ?? '');
    }
    if (TERMINAL_STEPS.includes(step.status)) {
      // Start the next step (e.g. check the new pull request) without waiting for the timer.
      self.again = true;
    }
    if (JSON.stringify(f.steps) !== before || f.status !== 'running') {
      // Keep what the user changed while this tick ran: toggles, edits of the tasks and steps.
      const latest = self.get(f.id);
      if (latest) {
        f.autopilot = latest.autopilot;
        f.autoMerge = latest.autoMerge;
        f.model = latest.model;
        f.tasks = latest.tasks;
        f.prMode = latest.prMode;
        f.template = latest.template;
        f.fixes = latest.fixes;
        const mine = new Map(f.steps.map((x) => [x.id, x]));
        f.steps = latest.steps.map((x) => mine.get(x.id) ?? x);
        if (latest.status === 'paused' || latest.status === 'stopped') {
          f.status = latest.status;
        }
      }
      self.save(f);
    }
  }

/**
 * Keeps the task's Azure DevOps state in step with the flow: in review once its own pull request is open,
 * closed once its work is finished (merged, reviewed when there is no merge step, or coded on the story branch).
 */
export async function onStepDone(self: FlowService, f: Flow, s: FlowStep): Promise<void> {
    const processTask = s.state?.workItemId as number | undefined;
    if (processTask !== undefined) {
      await self.moveTask(f, processTask, 'closed');
    }
    if (s.taskId === undefined || s.taskId === f.story.id) {
      return;
    }
    const steps = f.steps.filter((x) => x.taskId === s.taskId);
    const target =
      s.kind === 'implement'
        ? s.state?.shared
          ? 'closed'
          : 'review'
        : s.kind === 'merge' || (s.kind === 'pr-review' && !steps.some((x) => x.kind === 'merge'))
          ? 'closed'
          : undefined;
    if (target) {
      await self.moveTask(f, s.taskId, target);
    }
  }

export async function moveTask(self: FlowService, f: Flow, taskId: number, target: 'review' | 'closed'): Promise<void> {
    try {
      const area = self.area(f);
      const wi = await runs.workItem(area, taskId);
      if (!wi) {
        throw new Error('work item not found');
      }
      const fields = progressFields(wi, await runs.workItemStates(area, wi.type), target, area.stateAfterPullRequest);
      if (!fields.state) {
        return;
      }
      await runs.updateWorkItem(area, taskId, fields);
      self.log(f, `#${taskId} moved to ${fields.state}${target === 'closed' ? ' (remaining work 0)' : ''}.`);
    } catch (e) {
      self.log(f, `Could not move #${taskId} to ${target === 'closed' ? 'Closed' : 'review'}: ${errorMessage(e)}`, 'warn');
    }
  }

/** Picking a task up: Active (the in-progress state of its type) and assigned to you; done or resolved tasks keep their state. */
export async function pickUp(self: FlowService, f: Flow, taskId: number): Promise<void> {
    const area = self.area(f);
    try {
      const [wi, team] = await Promise.all([runs.workItem(area, taskId), runs.teamMembers(area)]);
      if (!wi) {
        throw new Error('work item not found');
      }
      const fields = pickUpFields(wi, await runs.workItemStates(area, wi.type), team.me);
      if (Object.keys(fields).length) {
        await runs.updateWorkItem(area, taskId, fields);
      }
      self.log(
        f,
        `#${taskId} picked up: ${fields.state ? `state ${fields.state}` : `state stays ${wi.state}`}, ${team.me ? `assigned to ${team.me.name}` : 'assignee unchanged (could not tell who you are)'}.`,
        team.me ? 'info' : 'warn',
      );
    } catch (e) {
      self.log(f, `Could not set #${taskId} to Active and assign it to you: ${errorMessage(e)}`, 'warn');
    }
  }

/** Follows an agent run of the step; returns it once it ended. */
export function followRun(self: FlowService, s: FlowStep, runId: string | undefined): Run | undefined {
    const r = runId ? runs.get(runId) : undefined;
    if (!r) {
      return undefined;
    }
    if (r.status === 'needsInput') {
      s.status = 'waiting';
      s.detail = 'The agent asks you a question: open the run to answer.';
      return undefined;
    }
    if (ACTIVE.includes(r.status)) {
      s.status = 'running';
      s.detail = r.meta.progress?.text ?? `Agent ${r.status}`;
      return undefined;
    }
    const restarts = (s.state?.restarts as number | undefined) ?? 0;
    if (r.status === 'stopped' && r.meta.interrupted && restarts < MAX_RESTARTS) {
      // The handler starts a new run on the next tick.
      Object.assign(s, { runIds: [], state: { ...s.state, restarts: restarts + 1, autopilotRun: undefined } });
      s.status = 'running';
      s.detail = 'Restarting the agent: the app restarted while it ran';
      self.kick();
      return undefined;
    }
    return r;
  }

export function prOf(self: FlowService, f: Flow, s: FlowStep): string | undefined {
    return s.prUrl ?? f.steps.find((x) => x.taskId === s.taskId && x.prUrl)?.prUrl;
  }

/** Merge results of the tasks a story or process step covers (or of its own task). */
export function merged(self: FlowService, f: Flow, s: FlowStep): { repo: string; commit: string; taskId?: number }[] {
    const wholeStory = s.taskId === f.story.id || f.tasks.some((t) => t.id === s.taskId && isProcessTask(t.title));
    const scope = wholeStory ? f.steps : f.steps.filter((x) => x.taskId === s.taskId);
    return scope
      .filter((x) => x.kind === 'merge' && typeof x.state?.mergeCommit === 'string' && typeof x.state?.repo === 'string')
      .map((x) => ({ repo: x.state!.repo as string, commit: x.state!.mergeCommit as string, taskId: x.taskId }));
  }

export function handlers(self: FlowService): Record<StepKind, (f: Flow, s: FlowStep) => Promise<void>> {
  return {
    implement: async (f, s) => {
      if (!s.runIds.length) {
        await self.pickUp(f, s.taskId!);
        // A fix cycle always gets its own pull request, also when the tasks share one.
        const shared = f.prMode === 'single' && !s.state?.fix;
        const run = await runs.startImplement(self.area(f), s.taskId!, self.repo(f, s.taskId), 'container', f.model, shared ? { storyId: f.story.id } : undefined);
        s.runIds.push(run.id);
        s.state = { ...s.state, shared: shared || undefined };
        s.detail = shared ? `Copilot is coding on the story branch #${f.story.id}` : 'Copilot is coding';
        return;
      }
      const r = self.followRun(s, s.runIds[s.runIds.length - 1]);
      if (!r) {
        return;
      }
      if (r.status !== 'done') {
        s.status = 'attention';
        s.error = `The implement run ${r.status}${r.meta.error ? `: ${r.meta.error}` : ''}. Retry, or set the pull request yourself.`;
        return;
      }
      if (s.state?.shared) {
        self.finish(s, 'done', `Coded and pushed to ${r.meta.branch ?? `#${f.story.id}`}; the pull request opens when every task is coded.`);
        self.log(f, `#${s.taskId}: pushed to ${r.meta.branch ?? 'the story branch'}.`);
        return;
      }
      if (!r.meta.prUrl) {
        s.status = 'attention';
        s.error = 'The run ended without a pull request URL. Set it on this step, or retry.';
        return;
      }
      for (const x of f.steps.filter((y) => y.taskId === s.taskId)) {
        x.prUrl ??= r.meta.prUrl;
      }
      self.finish(s, 'done', `Pull request opened: ${r.meta.prUrl}`);
      self.log(f, `#${s.taskId}: pull request ${r.meta.prUrl}.`);
    },

    'open-pr': async (f, s) => {
      if (!s.runIds.length) {
        const coded = f.steps.filter((x) => x.kind === 'implement' && x.status === 'done' && x.state?.shared).map((x) => x.taskId!);
        if (!coded.length) {
          s.status = 'attention';
          s.error = 'No task was coded on the story branch. Skip this step, or set the pull request yourself.';
          return;
        }
        const run = await runs.startPublish(self.area(f), f.story.id, coded, self.repo(f, coded[0]), f.model);
        s.runIds.push(run.id);
        s.detail = `Opening one pull request for ${coded.map((id) => `#${id}`).join(', ')}`;
        return;
      }
      const r = self.followRun(s, s.runIds[s.runIds.length - 1]);
      if (!r) {
        return;
      }
      if (r.status !== 'done' || !r.meta.prUrl) {
        s.status = 'attention';
        s.error = r.status !== 'done' ? `The pull request run ${r.status}${r.meta.error ? `: ${r.meta.error}` : ''}. Retry, or set the pull request yourself.` : 'The run ended without a pull request URL. Set it on this step, or retry.';
        return;
      }
      for (const x of f.steps.filter((y) => y.taskId === s.taskId)) {
        x.prUrl ??= r.meta.prUrl;
      }
      self.finish(s, 'done', `Pull request opened: ${r.meta.prUrl}`);
      self.log(f, `Story #${f.story.id}: pull request ${r.meta.prUrl}.`);
    },

    'pr-review': async (f, s) => {
      const url = self.prOf(f, s);
      const ref = url ? parsePrUrl(url) : undefined;
      if (!url) {
        s.status = 'attention';
        s.error = 'No pull request for this task yet. Set its URL on this step.';
        return;
      }
      s.prUrl = url;
      if (!ref) {
        s.status = 'waiting';
        s.detail = 'Azure DevOps pull request: review it there, then click Mark done.';
        return;
      }
      const attempt = s.state?.autopilotRun as string | undefined;
      if (attempt) {
        const r = self.followRun(s, attempt);
        if (!r) {
          return;
        }
        s.state = { ...s.state, autopilotRun: undefined, autopilotEndedAt: Date.now() };
        if (r.status !== 'done') {
          s.status = 'attention';
          s.error = `Auto-pilot run ${r.status}${r.meta.error ? `: ${r.meta.error}` : ''}.`;
          return;
        }
        self.log(f, `Auto-pilot finished on ${url}.`);
      }
      const pr = await prState(ref);
      if (pr.state === 'MERGED') {
        self.finish(s, 'done', 'Merged');
        return;
      }
      if (pr.state === 'CLOSED') {
        s.status = 'attention';
        s.error = 'The pull request was closed without merging.';
        return;
      }
      s.progress = await self.prLive(ref, pr);
      if (f.autopilot) {
        // Fixed threads stay open until resolved, which would block the merge.
        const handled = new Set(Object.keys((s.state?.attempts as Record<string, number>) ?? {}));
        for (const t of threadsToResolve(pr, handled)) {
          await resolveThread(t.id);
          t.resolved = true;
          self.log(f, `Auto-pilot resolved the fixed review thread on ${t.path ?? 'the pull request'} of ${url}.`);
        }
      }
      if (pr.mergeable === 'UNKNOWN') {
        // GitHub computes mergeability in the background: look again soon.
        self.kick(5_000);
      }
      const toFix = threadsToFix(pr);
      const attemptsSoFar = (s.state?.attempts as Record<string, number>) ?? {};
      const toAnswer = commentsToAddress(pr);
      const conflicts = pr.mergeable === 'CONFLICTING';
      const failingChecks = pr.checks === 'FAILURE' || pr.checks === 'ERROR';
      // One pass per head commit: if the auto-pilot pushed nothing, another pass would see the same state.
      const syncedThisHead = s.state?.syncedSha === pr.headSha;
      if (f.autopilot && (conflicts || failingChecks) && syncedThisHead && !toFix.length && !toAnswer.some((c) => (attemptsSoFar[c.key] ?? 0) < MAX_FIX_ATTEMPTS)) {
        // A fix without a commit (e.g. a renamed PR title) re-runs the checks a little later.
        const endedAt = (s.state?.autopilotEndedAt as number | undefined) ?? 0;
        if (failingChecks && !conflicts && Date.now() - endedAt < CHECKS_RERUN_GRACE_MS) {
          s.status = 'waiting';
          s.detail = 'Waiting for the checks to run again after the auto-pilot';
          return;
        }
        s.status = 'attention';
        s.state = { ...s.state, stuck: true };
        s.error = `Auto-pilot could not ${[conflicts && 'resolve the conflicts', failingChecks && 'fix the failing checks'].filter(Boolean).join(' or ')} (nothing new was pushed); please look at the pull request.`;
        return;
      }
      const needsSync = (conflicts || failingChecks) && !syncedThisHead;
      if ((toFix.length || toAnswer.length || needsSync) && f.autopilot) {
        const attempts = { ...attemptsSoFar };
        const fixable = toFix.filter((t) => (attempts[t.id] ?? 0) < MAX_FIX_ATTEMPTS);
        const answerable = toAnswer.filter((c) => (attempts[c.key] ?? 0) < MAX_FIX_ATTEMPTS);
        const sync = needsSync && (attempts.sync ?? 0) < MAX_FIX_ATTEMPTS;
        if (!fixable.length && !answerable.length && !sync) {
          s.status = 'attention';
          s.error = `Auto-pilot already tried ${MAX_FIX_ATTEMPTS} times on ${toFix.length || toAnswer.length ? `${toFix.length + toAnswer.length} comment(s)` : 'the conflicts or failing checks'}; please look at them.`;
          return;
        }
        [...fixable.map((t) => t.id), ...answerable.map((c) => c.key)].forEach((k) => (attempts[k] = (attempts[k] ?? 0) + 1));
        if (sync) {
          attempts.sync = (attempts.sync ?? 0) + 1;
        }
        const problems = { conflicts: sync && conflicts, failingChecks: sync && failingChecks };
        const run = await runs.startAutopilot(
          { workItemId: s.taskId, areaName: f.area, repo: self.repo(f, s.taskId), branch: pr.headBranch, prUrl: pr.url, prompt: autopilotPrompt(pr, fixable, s.taskId, problems, answerable), model: f.model },
          async () => self.kick(),
        );
        const what = [
          problems.conflicts && 'merge conflicts',
          problems.failingChecks && 'failing checks',
          fixable.length && `${fixable.length} review comment(s)`,
          answerable.length && `${answerable.length} conversation comment(s)`,
        ]
          .filter(Boolean)
          .join(', ');
        s.runIds.push(run.id);
        s.state = { ...s.state, attempts, autopilotRun: run.id, syncedSha: sync ? pr.headSha : s.state?.syncedSha };
        s.status = 'running';
        s.detail = `Auto-pilot is fixing: ${what}`;
        self.log(f, `Auto-pilot started on ${what} of ${url}.`);
        return;
      }
      const blockers = mergeBlockers(pr);
      if (!blockers.length) {
        self.finish(s, 'done', 'Approved, checks green, no open thread');
        return;
      }
      s.status = 'waiting';
      s.detail =
        (toFix.length || toAnswer.length) && !f.autopilot
          ? `${toFix.length + toAnswer.length} comment(s) to address (auto-pilot is off); ${blockers.join(', ')}`
          : copilotReviewPending(pr)
            ? `Waiting for the Copilot review; ${blockers.filter((b) => !/Copilot/.test(b)).join(', ') || 'then checks again'}`
            : `Waiting: ${blockers.join(', ')}`;
    },

    merge: async (f, s) => {
      const url = self.prOf(f, s);
      const ref = url ? parsePrUrl(url) : undefined;
      if (!url) {
        s.status = 'attention';
        s.error = 'No pull request for this task. Set its URL on this step.';
        return;
      }
      s.prUrl = url;
      if (!ref) {
        s.status = 'waiting';
        s.detail = 'Azure DevOps pull request: complete it there, then click Mark done.';
        return;
      }
      const pr = await prState(ref);
      const repo = `${ref.owner}/${ref.repo}`;
      if (pr.state === 'MERGED') {
        s.state = { ...s.state, mergeCommit: pr.mergeCommit, repo };
        self.finish(s, 'done', `Merged (${pr.mergeCommit?.slice(0, 7) ?? '?'})`);
        return;
      }
      if (pr.state === 'CLOSED') {
        s.status = 'attention';
        s.error = 'The pull request was closed without merging.';
        return;
      }
      s.progress = await self.prLive(ref, pr);
      if (pr.inMergeQueue) {
        // Also covers a pull request queued from GitHub directly.
        s.state = { ...s.state, queued: true, repo };
        s.status = 'waiting';
        s.detail = 'In the merge queue: GitHub merges it when the queue checks pass.';
        return;
      }
      if (s.state?.queued) {
        s.state = { ...s.state, queued: undefined };
        s.status = 'attention';
        s.error = 'The pull request left the merge queue without being merged (usually its queue checks failed). Fix it, then Retry.';
        return;
      }
      const review = f.steps.find((x) => x.kind === 'pr-review' && x.taskId === s.taskId);
      const reviewWork = [
        pr.mergeable === 'CONFLICTING' && `conflicts with ${pr.baseBranch}`,
        threadsToFix(pr).length && 'new review comments',
        commentsToAddress(pr).some((c) => ((review?.state?.attempts as Record<string, number> | undefined)?.[c.key] ?? 0) < MAX_FIX_ATTEMPTS) && 'new comments',
        (pr.checks === 'FAILURE' || pr.checks === 'ERROR') && review?.state?.syncedSha !== pr.headSha && 'failing checks',
      ].filter((x): x is string => !!x);
      if (reviewWork.length && f.autopilot && review) {
        // The pull request changed after the review passed: the review step's auto-pilot takes it again.
        const what = reviewWork.join(', ');
        Object.assign(review, {
          status: 'running',
          endedAt: undefined,
          detail: what,
          state: { ...review.state, syncedSha: pr.mergeable === 'CONFLICTING' ? undefined : review.state?.syncedSha },
        });
        Object.assign(s, { status: 'pending', detail: `Back to PR review: ${what}` });
        self.log(f, `${url}: ${what}; back to PR review for the auto-pilot.`);
        self.kick();
        return;
      }
      const blockers = mergeBlockers(pr);
      if (blockers.length) {
        s.status = 'waiting';
        s.detail = `Not mergeable yet: ${blockers.join(', ')}`;
        return;
      }
      if (!f.autoMerge) {
        if (s.detail?.startsWith('Ready to merge') !== true) {
          self.notify(f, 'prReady', `${f.name}: ready to merge`, url);
        }
        s.status = 'waiting';
        s.detail = 'Ready to merge: click Merge, or turn on auto-merge.';
        return;
      }
      const merged = await mergePr(pr);
      if ('queued' in merged) {
        s.state = { ...s.state, queued: true, repo };
        s.status = 'waiting';
        s.detail = 'In the merge queue: GitHub merges it when the queue checks pass.';
        self.log(f, `Added ${url} to the merge queue.`);
        return;
      }
      s.state = { ...s.state, mergeCommit: merged.sha, repo };
      self.finish(s, 'done', `Auto-merged (${merged.sha.slice(0, 7)})`);
      self.log(f, `Auto-merged ${url}.`);
    },

    'wait-dev': async (f, s) => {
      const merged = self.merged(f, s);
      if (!merged.length) {
        s.status = 'attention';
        s.error = 'No merged pull request to wait for. Skip this step or merge first.';
        return;
      }
      const done: string[] = [];
      const waiting: string[] = [];
      const tags = { ...((s.state?.tags as Record<string, string>) ?? {}) };
      const onDevSince = { ...((s.state?.onDevSince as Record<string, number>) ?? {}) };
      for (const m of merged) {
        const targets = await self.commitComponents(s, m.repo, m.commit);
        if (!targets) {
          s.status = 'attention';
          s.error = `Unknown GitOps component for ${m.repo}. Open Deploy on a task once, pick it and keep "Remember", then Retry.`;
          return;
        }
        if (!targets.length) {
          done.push(`${m.repo} ${m.commit.slice(0, 7)} changes no deployed component`);
          continue;
        }
        for (const { component, tagPrefix } of targets) {
          const key = `${m.commit}:${component}`;
          const tag = tags[key] ?? (await githubTagForCommit(m.repo, m.commit, tagPrefix));
          if (!tag) {
            waiting.push(`${component}: CI has not tagged ${m.commit.slice(0, 7)} yet`);
            continue;
          }
          tags[key] = tag;
          const state = await deployments.componentState(component);
          if (!state.dev || compareVersions(state.dev, tag) < 0) {
            waiting.push(`${component}: dev is ${state.dev ?? '?'}, waiting for ${tag}`);
            continue;
          }
          onDevSince[key] ??= Date.now();
          // Quiet services or logs without an image tag: the GitOps dev branch having the tag (or a later one) is enough after a while.
          const rollout = await deployments.checkDatadog(state.services, tag, 'dev', Date.now() - onDevSince[key] >= ROLLOUT_GRACE_MS);
          if (!rollout.ok && rollout.method !== 'none') {
            waiting.push(`${component}: ${rollout.detail}`);
            continue;
          }
          done.push(`${component} ${state.dev}`);
        }
      }
      s.state = { ...s.state, tags, onDevSince };
      if (waiting.length) {
        s.status = 'waiting';
        s.detail = waiting.join('; ');
        return;
      }
      self.finish(s, 'done', `On dev: ${done.join(', ')}`);
    },

    'test-local': async (f, s) => self.testStep(f, s, 'local'),
    'technical-test': async (f, s) => self.testStep(f, s, 'dev'),
    'deploy-stg': async (f, s) => self.deployStep(f, s, 'stg'),
    'deploy-prd': async (f, s) => self.deployStep(f, s, 'prd'),

    approval: async (_f, s) => {
      s.status = 'waiting';
      s.detail = 'Waiting for you: click Continue when ready.';
    },
  };
}

export async function testStep(self: FlowService, f: Flow, s: FlowStep, environment: 'dev' | 'local'): Promise<void> {
    if (!s.runIds.length) {
      const fix = f.fixes?.find((x) => x.cycle === s.state?.fix);
      const retest = fix && { cycle: fix.cycle, findings: fix.findings, pageUrl: fix.pageUrl, fixPrUrl: f.steps.find((x) => x.taskId === fix.taskId && x.prUrl)?.prUrl };
      // The tester documents the Technical test task when the story has one.
      const run = await runs.startTest(self.area(f), (s.state?.workItemId as number | undefined) ?? s.taskId!, environment, self.repo(f, s.taskId), retest);
      s.runIds.push(run.id);
      s.detail = retest ? `Re-testing ${retest.findings.length} finding(s)` : 'Testing';
      return;
    }
    const r = self.followRun(s, s.runIds[s.runIds.length - 1]);
    if (!r) {
      return;
    }
    if (r.status === 'done' && r.meta.outcome === 'passed') {
      self.finish(s, 'done', r.meta.summary?.slice(0, 200) ?? 'Passed');
      return;
    }
    s.status = 'attention';
    const findings = environment === 'dev' && r.status === 'done' ? (r.meta.findings ?? []) : [];
    if (findings.length) {
      s.state = { ...s.state, findings, pageUrl: r.meta.pageUrl ?? s.state?.pageUrl };
      s.error = `Test outcome: ${r.meta.outcome ?? 'unknown'}, ${findings.length} finding(s). Choose Fix or Accept for each below, or Retry / Skip.`;
      return;
    }
    s.error = r.status === 'done' ? `Test outcome: ${r.meta.outcome ?? 'unknown'}. Open the run, then Retry, Skip or Mark done.` : `The test run ${r.status}.`;
  }

/**
 * The human's call on each finding of a technical test: accepted ones are recorded on the story with the reason;
 * the others go into a fix cycle (a new task under the story, coded and merged, then dev and a re-test of those cases).
 */
export async function decideFindings(self: FlowService, id: string, stepId: string, input: { decisions: FindingDecision[]; repo?: string }): Promise<Flow> {
    const f = self.getOrThrow(id);
    const s = f.steps.find((x) => x.id === stepId);
    if (!s) {
      throw Object.assign(new Error('Step not found.'), { statusCode: 404 });
    }
    const findings = (s.state?.findings as TestFinding[] | undefined) ?? [];
    if (s.kind !== 'technical-test' || s.status !== 'attention' || !findings.length) {
      throw new Error('This step has no test findings waiting for a decision.');
    }
    const { fix, accept } = splitDecisions(findings, input.decisions);
    const cycle = (f.fixes?.length ?? 0) + 1;
    if (fix.length && cycle > MAX_TEST_FIX_CYCLES) {
      throw new Error(`The flow already ran ${MAX_TEST_FIX_CYCLES} fix cycles: accept the remaining findings, or Skip this step.`);
    }
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos);
    if (input.repo && !repos.some((r) => r.name === input.repo)) {
      throw new Error(`Repository "${input.repo}" is not configured in Settings.`);
    }
    const area = self.area(f);
    const pageUrl = s.state?.pageUrl as string | undefined;
    if (accept.length) {
      await runs.addWorkItemComment(area, f.story.id, acceptedHtml(accept, pageUrl));
      s.state = { ...s.state, accepted: [...((s.state?.accepted as unknown[]) ?? []), ...accept] };
      self.log(f, `Accepted ${accept.map((a) => a.id).join(', ')} of "${s.title}" without a fix (reason recorded on #${f.story.id}).`, 'warn');
    }
    if (!fix.length) {
      self.finish(s, 'done', `Passed with ${accept.length} accepted finding(s)`);
      s.error = undefined;
      await self.onStepDone(f, s);
    } else {
      const story = await runs.workItem(area, f.story.id);
      if (!story) {
        throw new Error(`Story #${f.story.id} not found.`);
      }
      const repo = input.repo ?? self.repo(f, s.taskId).name;
      const taskId = await runs.createChildTask(area, story, `Fix technical test findings (${cycle})`, fixTaskHtml(fix, pageUrl, cycle));
      f.fixes = [...(f.fixes ?? []), { cycle, taskId, repo, findings: fix, pageUrl }];
      f.steps.splice(f.steps.indexOf(s) + 1, 0, ...fixCycleSteps(templateOf(f), s, taskId, cycle));
      // Not onStepDone: the Technical test task stays open until the re-test passes.
      self.finish(s, 'done', `${fix.length} finding(s) sent to fix cycle ${cycle} (#${taskId})${accept.length ? `, ${accept.length} accepted` : ''}`);
      s.error = undefined;
      self.log(f, `Fix cycle ${cycle}: created #${taskId} in ${repo} for ${fix.map((x) => x.id).join(', ')}.`);
    }
    if (f.status === 'attention') {
      f.status = 'running';
    }
    self.save(f);
    self.kick();

    return f;
  }

/** Where the pull request's checks or merge queue stand, with the job step or pipeline stage of running checks. */
export async function prLive(self: FlowService, ref: PrRef, pr: PrState): Promise<FlowStep['progress']> {
    const locate = async (c: CheckInfo): Promise<string | undefined> => (c.actionsJobId ? actionsJobStep(ref, c.actionsJobId) : c.url ? pipelinePositionOf(c.url) : undefined);
    try {
      return await prProgress(pr, locate);
    } catch {
      return undefined;
    }
  }

/** Components to release and the tag the flow's work produced on each, as the Deploy button finds them. */
export async function releaseTargets(self: FlowService, f: Flow, s: FlowStep, env: 'stg' | 'prd', workItemId: number): Promise<{ targets: { component: string; taskTag?: string; repo?: string }[] } | { wait: string } | { attention: string }> {
    const merged = self.merged(f, s);
    if (!merged.length) {
      // Nothing merged by this flow: read the linked pull requests like the Deploy dialog.
      const a = await deployments.analyze(workItemId, env);
      if (!a.prs.some((p) => p.merged)) {
        return { attention: `No merged pull request is linked to #${workItemId} (or its parent). Merge first, or deploy from the Work items page.` };
      }
      if (a.suggested.length !== 1) {
        return { attention: `${a.suggested.length ? 'Several components match' : 'The GitOps component is not known'}: open Deploy on #${workItemId} in Work items once, pick it and keep "Remember", then Retry.` };
      }
      const component = a.suggested[0];

      return { targets: [{ component, taskTag: a.componentTags[component] ?? a.taskTag, repo: a.repos.length === 1 ? a.repos[0] : undefined }] };
    }
    const tags = { ...((s.state?.tags as Record<string, string>) ?? {}) };
    const byComponent = new Map<string, { component: string; taskTag?: string; repo: string }>();
    for (const m of merged) {
      const targets = await self.commitComponents(s, m.repo, m.commit);
      if (!targets) {
        return { attention: `Unknown GitOps component for ${m.repo}. Open Deploy on #${workItemId} in Work items once, pick it and keep "Remember", then Retry.` };
      }
      for (const { component, tagPrefix } of targets) {
        const key = `${m.commit}:${component}`;
        const tag = tags[key] ?? (await githubTagForCommit(m.repo, m.commit, tagPrefix));
        if (!tag) {
          return { wait: `${component}: CI has not tagged ${m.commit.slice(0, 7)} yet` };
        }
        tags[key] = tag;
        const known = byComponent.get(component);
        if (!known?.taskTag || compareVersions(tag, known.taskTag) > 0) {
          byComponent.set(component, { component, taskTag: tag, repo: m.repo });
        }
      }
    }
    s.state = { ...s.state, tags };
    if (!byComponent.size) {
      return { attention: 'The merged pull requests change no deployed component. Skip this step.' };
    }

    return { targets: [...byComponent.values()] };
  }

/** Components a merged commit ships, kept on the step so GitHub is asked once. */
export async function commitComponents(self: FlowService, s: FlowStep, repo: string, commit: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
    const known = (s.state?.components as Record<string, { component: string; tagPrefix: string }[]> | undefined)?.[commit];
    if (known) {
      return known;
    }
    const found = await deployments.componentsForCommit(repo, commit);
    if (found) {
      s.state = { ...s.state, components: { ...((s.state?.components as object) ?? {}), [commit]: found } };
    }

    return found;
  }

export async function deployStep(self: FlowService, f: Flow, s: FlowStep, env: 'stg' | 'prd'): Promise<void> {
    if (!s.deploymentIds?.length) {
      const workItemId = (s.state?.workItemId as number | undefined) ?? f.story.id;
      const workItemTitle = (s.state?.workItemTitle as string | undefined) ?? f.tasks.find((t) => t.id === workItemId)?.title ?? f.story.title;
      const plan = await self.releaseTargets(f, s, env, workItemId);
      if ('attention' in plan) {
        s.status = 'attention';
        s.error = plan.attention;
        return;
      }
      if ('wait' in plan) {
        s.status = 'waiting';
        s.detail = plan.wait;
        return;
      }
      const ids: string[] = [];
      const already: string[] = [];
      const waiting: string[] = [];
      for (const t of plan.targets) {
        const active = deployments.list(200).find((d) => d.component === t.component && d.env === env && ['queued', 'awaiting-approval', 'ready-to-merge', 'merged'].includes(d.status));
        if (active && t.taskTag && !atLeastVersion(active.releaseTag, t.taskTag)) {
          // Following it would finish this step without the task's changes.
          waiting.push(`${t.component}: the running ${env} deployment of ${active.releaseTag} does not include ${t.taskTag}; waiting for it to finish`);
          continue;
        }
        if (active) {
          ids.push(active.id);
          self.log(f, `Following the ${env} deployment of ${t.component} ${active.releaseTag}.`);
          continue;
        }
        const decision = releaseDecision(env, t.taskTag, await deployments.componentState(t.component));
        if (decision.kind === 'already') {
          already.push(`${t.component}: ${decision.detail}`);
          continue;
        }
        if (decision.kind !== 'start') {
          waiting.push(`${t.component}: ${decision.detail}`);
          continue;
        }
        const d = await deployments.start({ env, component: t.component, workItemId, workItemTitle, taskTag: t.taskTag, repo: t.repo, area: f.area });
        ids.push(d.id);
        self.log(f, `Started the ${env} deployment of ${t.component} ${d.releaseTag}${t.taskTag ? ` (task tag ${t.taskTag})` : ''}.`);
      }
      if (waiting.length && !ids.length) {
        s.status = 'waiting';
        s.detail = waiting.join('; ');
        return;
      }
      if (!ids.length) {
        self.finish(s, 'done', already.join('; '));
        return;
      }
      s.deploymentIds = ids;
      s.detail = 'Release pipeline running';
      return;
    }
    const list = s.deploymentIds.map((id) => deployments.get(id)).filter((d): d is NonNullable<typeof d> => !!d);
    if (list.some((d) => d.status === 'failed' || d.status === 'cancelled')) {
      s.status = 'attention';
      s.error = `Deployment ${list.find((d) => d.status === 'failed' || d.status === 'cancelled')!.status}. Check the Deployments page.`;
      return;
    }
    if (list.every((d) => d.status === 'deployed')) {
      self.finish(s, 'done', list.map((d) => `${d.component} ${d.releaseTag} deployed`).join(', '));
      return;
    }
    const ready = list.filter((d) => d.status === 'ready-to-merge');
    s.progress = {
      items: await Promise.all(
        list
          .filter((d) => d.status !== 'deployed')
          .map(async (d) => ({
            label: `${d.component} ${d.releaseTag}`,
            state: d.status === 'queued' || d.status === 'merged' ? ('running' as const) : ('queued' as const),
            detail:
              d.status === 'queued'
                ? `release pipeline: ${(d.runUrl && (await pipelinePositionOf(d.runUrl).catch(() => undefined))) || 'running'}`
                : d.status === 'awaiting-approval'
                  ? 'release PR waiting for approvals'
                  : d.status === 'ready-to-merge'
                    ? 'release PR ready to merge'
                    : `rolling out${d.rollout?.detail ? `: ${d.rollout.detail}` : ''}`,
            url: d.status === 'queued' ? d.runUrl : d.pr?.url,
          })),
      ),
      at: Date.now(),
    };
    if (ready.length) {
      if (s.detail?.startsWith('Ready') !== true) {
        self.notify(f, 'prReady', `${f.name}: release PR ready to merge`, ready.map((d) => d.component).join(', '));
      }
      s.status = 'waiting';
      s.detail = `Ready to merge: ${ready.map((d) => d.component).join(', ')} (Deployments page)`;
      return;
    }
    s.status = list.some((d) => d.status === 'awaiting-approval') ? 'waiting' : 'running';
    s.detail = list.map((d) => `${d.component}: ${d.status === 'awaiting-approval' ? 'waiting for approvals' : d.status === 'merged' ? 'rolling out' : 'pipeline running'}`).join('; ');
  }

export async function stopRuns(self: FlowService, s: FlowStep): Promise<void> {
    for (const runId of s.runIds) {
      const r = runs.get(runId);
      if (r && ACTIVE.includes(r.status)) {
        await runs.stop(runId);
      }
    }
  }

export function finish(self: FlowService, s: FlowStep, status: FlowStep['status'], detail?: string): void {
    s.status = status;
    s.detail = detail;
    s.endedAt = Date.now();
    s.progress = undefined;
  }
