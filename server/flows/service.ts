import { pickUpFields, progressFields } from '../trackers/assignment.js';
import { all, one, run as dbRun } from '../db.js';
import { atLeastVersion, compareVersions, githubTagForCommit, pipelinePositionOf } from '../deploy/ado.js';
import { ROLLOUT_GRACE_MS, deployments, releaseDecision } from '../deploy/service.js';
import { bus, type NotificationKind, notify } from '../events.js';
import { runs } from '../runs/manager.js';
import { LIVE_CONSOLE } from '../runs/prompts.js';
import { ACTIVE, type Run } from '../runs/run.js';
import { type TrackerArea, defaults, type RepoConfig, settings } from '../settings.js';
import { errorMessage, newId } from '../util.js';
import {
  AUTOPILOT_NEEDS_DECISION,
  AUTOPILOT_SIGNATURE,
  type CheckInfo,
  type PrComment,
  type PrRef,
  type PrState,
  type ReviewThread,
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
} from './github.js';
import {
  DEFAULT_TEMPLATES,
  type Flow,
  type FlowStep,
  type FlowTask,
  type FlowTemplate,
  MAX_TEST_FIX_CYCLES,
  type PrMode,
  STEP_KINDS,
  type StepKind,
  type StepScope,
  TERMINAL_STEPS,
  expandTemplate,
  fixCycleSteps,
  isProcessTask,
  processStepOf,
  stepKey,
  templateOf,
} from './types.js';
import { type FindingDecision, acceptedHtml, fixTaskHtml, splitDecisions } from './findings.js';
import type { TestFinding } from '../engine/types.js';

const TICK_MS = 20_000;
/** Auto-pilot attempts per review thread before asking the human. */
const MAX_FIX_ATTEMPTS = 3;
/** Automatic restarts of a step whose agent run was cut by an app restart. */
const MAX_RESTARTS = 2;
/** How long failing checks may stay failing after an auto-pilot run that pushed nothing, while they re-run. */
const CHECKS_RERUN_GRACE_MS = 5 * 60_000;
/** How often a flow that needs you looks at the pull request of its blocked step again. */
const RECHECK_MS = 2 * 60_000;
const TEMPLATES_KEY = 'flows.templates';
/** The story states a flow may start from (before work began; ADO does not always allow going back to Approved). */
const STORY_START_STATES = ['Approved', 'New'];
const CODING_KINDS: StepKind[] = ['implement', 'pr-review', 'merge'];
const PROCESS_KINDS: StepKind[] = ['wait-dev', 'technical-test', 'deploy-stg', 'deploy-prd'];

interface Row {
  id: string;
  created_at: number;
  updated_at: number;
  status: Flow['status'];
  data: string;
}

const toFlow = (r: Row): Flow => {
  const f = JSON.parse(r.data) as Flow;
  // FA test steps of older flows: the FA test is never part of a flow.
  const kept = (s: { kind: string }): boolean => s.kind !== 'fa-test';
  return { ...f, steps: f.steps.filter(kept), template: f.template?.filter(kept), id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, status: r.status };
};

export { pickUpFields };

function autopilotPrompt(
  pr: PrState,
  threads: ReviewThread[],
  taskId: number | undefined,
  problems: { conflicts: boolean; failingChecks: boolean } = { conflicts: false, failingChecks: false },
  comments: PrComment[] = [],
): string {
  const list = threads.map((t) => {
    const last = t.comments[t.comments.length - 1];
    const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ''}` : 'general';
    const history = t.comments.map((c) => `    - ${c.author}: ${c.body.replace(/\s+/g, ' ').slice(0, 1500)}`).join('\n');
    return `- Comment id ${last.id} (${where}, ${last.url})${t.outdated ? ' [outdated: the code moved since]' : ''}\n${history}`;
  });
  const conversation = comments.map((c) => `- ${c.author} (${c.url}): ${c.body.replace(/\s+/g, ' ').slice(0, 1500)}`);
  const issues = [
    ...(problems.conflicts ? [`- The pull request has merge conflicts with \`${pr.baseBranch}\`.`] : []),
    ...(problems.failingChecks ? ['- Its checks are failing.'] : []),
    ...(threads.length ? ['- Reviewers left these unresolved comments:', '', ...list] : []),
    ...(conversation.length ? ['- Team members commented on the pull request conversation:', '', ...conversation] : []),
  ];
  const steps = [
    `Sync: \`git fetch origin\`, stay on \`${pr.headBranch}\` and bring it up to date with origin/${pr.headBranch} (\`git pull --ff-only\`; if it diverged, rebase on origin/${pr.headBranch}).`,
    `Always merge the latest base: \`git merge origin/${pr.baseBranch}\`. Resolve every conflict keeping the intent of both sides; never drop changes of ${pr.baseBranch}.`,
    ...(problems.failingChecks
      ? ['Read the failing checks of the pull request (GitHub MCP server: check runs and job logs of the head commit), reproduce the failure locally and fix its cause; never skip or disable tests to get green.']
      : []),
    ...(threads.length || conversation.length
      ? ['For each comment, make the change it asks for when it is correct. When you disagree, or it needs a human decision, do not change code for it and explain why in your reply.']
      : []),
    `Build and run the relevant tests. Commit following the repository conventions${taskId ? ` (subject starting with \`#${taskId} fix:\`)` : ' (reuse the work item reference of the existing commits of the branch, e.g. `AB#123 fix:`)'}, then push to origin ${pr.headBranch} with a normal push (never force). ${LIVE_CONSOLE}`,
    ...(threads.length
      ? [
          `Reply to EACH review comment above on GitHub with the GitHub MCP server (\`add_reply_to_pull_request_comment\` with the comment id): what you changed (with the commit sha) or why you did not. When you did not change the code for it, start the reply with exactly \`${AUTOPILOT_NEEDS_DECISION}\`. End every reply with a blank line and exactly these two lines:\n${AUTOPILOT_SIGNATURE}`,
          'Threads you fixed are resolved automatically after your run; do not resolve, dismiss or hide threads yourself.',
        ]
      : []),
    ...(conversation.length
      ? [
          `Answer the conversation comments with ONE comment on the pull request (GitHub MCP server \`add_issue_comment\` on the pull request number): for each, mention its author, quote it briefly and say what you changed (with the commit sha) or why you did not. End it with a blank line and exactly these two lines:\n${AUTOPILOT_SIGNATURE}`,
        ]
      : []),
    'Never approve, merge or close the pull request: the reviewer decides.',
    'Call `report_status` of the `orchestrator` MCP server once with a short summary.',
  ];
  return [
    `You are the auto-pilot of pull request ${pr.url} (branch \`${pr.headBranch}\`, base \`${pr.baseBranch}\`). It needs work:`,
    ...issues,
    '',
    'Steps:',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
  ].join('\n');
}

export function normalizeTemplate(t: { name?: string; steps?: { kind: StepKind; scope: StepScope }[] }): { name: string; steps: { kind: StepKind; scope: StepScope }[] } {
  const name = String(t.name ?? '').trim().slice(0, 100);
  if (!name) {
    throw new Error('The template needs a name.');
  }
  const steps = (Array.isArray(t.steps) ? t.steps : []).filter((s) => STEP_KINDS[s.kind] && STEP_KINDS[s.kind].scopes.includes(s.scope));
  if (!steps.length) {
    throw new Error('Add at least one step.');
  }

  return { name, steps };
}

export class FlowService {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private again = false;
  private stopped = false;
  private readonly rechecked = new Map<string, number>();

  templates(): FlowTemplate[] {
    const custom = settings.get<FlowTemplate[]>(TEMPLATES_KEY, []).map((t) => ({ ...t, steps: t.steps.filter((s) => STEP_KINDS[s.kind]) }));
    return [...DEFAULT_TEMPLATES, ...custom];
  }

  saveTemplate(t: { id?: string; name: string; steps: { kind: StepKind; scope: StepScope }[] }): FlowTemplate {
    const { name, steps } = normalizeTemplate(t);
    if (DEFAULT_TEMPLATES.some((d) => d.id === t.id)) {
      throw new Error('Built-in templates cannot be changed; save a copy under a new name.');
    }
    const custom = settings.get<FlowTemplate[]>(TEMPLATES_KEY, []);
    const saved: FlowTemplate = { id: t.id && custom.some((c) => c.id === t.id) ? t.id : newId(), name, steps };
    settings.set(TEMPLATES_KEY, [...custom.filter((c) => c.id !== saved.id), saved]);
    return saved;
  }

  deleteTemplate(id: string): void {
    settings.set(
      TEMPLATES_KEY,
      settings.get<FlowTemplate[]>(TEMPLATES_KEY, []).filter((c) => c.id !== id),
    );
  }

  list(limit = 50): Flow[] {
    return all<Row>('SELECT * FROM flows ORDER BY created_at DESC LIMIT ?', limit).map(toFlow);
  }

  /** The flow of each story (the latest when there are several), read in SQL so the step data is never loaded. */
  storyFlows(): { storyId: number; id: string; status: Flow['status']; done: number; total: number }[] {
    const rows = all<{ storyId: number; id: string; status: Flow['status']; done: number; total: number }>(
      `SELECT f.id, f.status, json_extract(f.data, '$.story.id') AS storyId,
         (SELECT count(*) FROM json_each(f.data, '$.steps')) AS total,
         (SELECT count(*) FROM json_each(f.data, '$.steps') WHERE json_extract(value, '$.status') IN ('done', 'skipped')) AS done
       FROM flows f ORDER BY f.created_at DESC`,
    );

    return rows.filter((r, i) => rows.findIndex((x) => x.storyId === r.storyId) === i);
  }

  get(id: string): Flow | undefined {
    const row = one<Row>('SELECT * FROM flows WHERE id = ?', id);
    return row && toFlow(row);
  }

  private getOrThrow(id: string): Flow {
    const f = this.get(id);
    if (!f) {
      throw Object.assign(new Error('Flow not found.'), { statusCode: 404 });
    }
    return f;
  }

  private save(f: Flow): Flow {
    f.updatedAt = Date.now();
    const { id, createdAt, updatedAt, status, ...rest } = f;
    dbRun(
      `INSERT INTO flows(id, created_at, updated_at, status, data) VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status, data = excluded.data`,
      id,
      createdAt,
      updatedAt,
      status,
      JSON.stringify(rest),
    );
    bus.publish('flow', { id, status });
    return f;
  }

  private log(f: Flow, text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    f.events.push({ at: Date.now(), text, level });
    if (f.events.length > 300) {
      f.events.splice(0, f.events.length - 300);
    }
  }

  private notify(f: Flow, kind: NotificationKind, title: string, body: string): void {
    notify({ kind, title, body, link: `/flows/${f.id}`, tag: `flow-${f.id}` });
  }

  create(input: {
    area: string;
    story: { id: number; title: string; url?: string };
    tasks: FlowTask[];
    templateId?: string;
    steps?: { kind: StepKind; scope: StepScope }[];
    model?: string;
    autopilot: boolean;
    autoMerge: boolean;
    prMode?: PrMode;
  }): Flow {
    const prMode = input.prMode === 'single' ? 'single' : 'per-task';
    const existing = this.storyFlows().find((x) => x.storyId === input.story.id);
    if (existing) {
      throw Object.assign(new Error(`#${input.story.id} already has a flow (${existing.status}): open it, or delete it to start over.`), { statusCode: 409 });
    }
    this.checkTasks(input.tasks, prMode);
    if (!input.tasks.length && (input.steps ?? []).some((s) => s.scope === 'each-task')) {
      throw new Error('Pick at least one task.');
    }
    const template = input.steps?.length ? { id: undefined, steps: input.steps } : this.templates().find((t) => t.id === input.templateId);
    if (!template) {
      throw new Error('Pick a template.');
    }
    const f: Flow = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: `#${input.story.id} ${input.story.title}`.slice(0, 200),
      status: 'running',
      area: input.area,
      story: input.story,
      tasks: input.tasks,
      templateId: template.id,
      template: template.steps,
      prMode,
      model: input.model,
      autopilot: input.autopilot,
      autoMerge: input.autoMerge,
      steps: expandTemplate(template.steps, input.tasks, input.story.id, prMode),
      events: [],
    };
    this.log(
      f,
      `Flow started with ${f.steps.length} steps (${prMode === 'single' ? 'one pull request for the story' : 'a pull request per task'}, auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}).`,
    );
    this.save(f);
    this.kick();
    return f;
  }

  /** Starts a flow for an Approved (or New) story, and sets the story Active and assigned to you. */
  async start(input: Parameters<FlowService['create']>[0]): Promise<Flow> {
    const area = this.area({ area: input.area } as Flow);
    const story = await runs.workItem(area, input.story.id);
    if (!story) {
      throw new Error(`#${input.story.id} not found.`);
    }
    if (!STORY_START_STATES.some((s) => s.toLowerCase() === story.state.toLowerCase())) {
      throw new Error(`#${input.story.id} is ${story.state}: a flow only starts on a story in state ${STORY_START_STATES.join(' or ')}.`);
    }
    const f = this.create(input);
    await this.pickUp(f, story.id);
    this.save(f);

    return f;
  }

  /**
   * Takes over a GitHub pull request opened outside Orrery: the auto-pilot handles its checks, conflicts and comments
   * until it is ready to merge, then it is merged by you (or by auto-merge). No work item is changed.
   */
  async adoptPr(input: { url: string; autopilot: boolean; autoMerge: boolean; model?: string }): Promise<Flow> {
    const ref = parsePrUrl(input.url);
    if (!ref) {
      throw new Error('Paste a GitHub pull request URL (https://github.com/owner/repo/pull/123).');
    }
    const pr = await prState(ref);
    if (pr.state !== 'OPEN') {
      throw new Error(`The pull request is ${pr.state.toLowerCase()}.`);
    }
    const open = this.list(500).find((x) => x.pr?.url === pr.url && !['done', 'stopped'].includes(x.status));
    if (open) {
      throw Object.assign(new Error(`A flow already watches this pull request (${open.status}): open it, or stop it to start over.`), { statusCode: 409 });
    }
    const slug = `${ref.owner}/${ref.repo}`.toLowerCase();
    const configured = settings
      .get<RepoConfig[]>('repos', defaults.repos)
      .find((r) => r.url.toLowerCase().replace(/\.git$/, '').replace(/\/$/, '').endsWith(`github.com/${slug}`));
    const repo = configured ?? { name: `${ref.owner}-${ref.repo}`, url: `https://github.com/${ref.owner}/${ref.repo}.git` };
    const step = (kind: StepKind, title: string): FlowStep => ({ id: newId(), kind, title, status: 'pending', runIds: [], prUrl: pr.url });
    const f: Flow = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      name: `${ref.repo}#${ref.number} ${pr.title}`.slice(0, 200),
      status: 'running',
      area: settings.get<string>('tracker.activeArea', ''),
      story: { id: 0, title: pr.title },
      tasks: [],
      template: [
        { kind: 'pr-review', scope: 'each-task' },
        { kind: 'merge', scope: 'each-task' },
      ],
      model: input.model,
      autopilot: input.autopilot,
      autoMerge: input.autoMerge,
      storyPickedUp: true,
      pr: { url: pr.url, title: pr.title, repo },
      steps: [step('pr-review', 'PR review'), step('merge', 'Merge')],
      events: [],
    };
    this.log(
      f,
      `Watching ${pr.url} (${configured ? `repository ${repo.name}` : `${slug}, not in Settings > Repositories`}; auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}).`,
    );
    this.save(f);
    this.kick();

    return f;
  }

  /** Tasks of the flow's story, for adding tasks while editing. */
  async storyTasks(id: string): Promise<{ id: number; title: string; state: string }[]> {
    const f = this.getOrThrow(id);
    const children = await runs.workItemChildren(this.area(f), f.story.id);

    return children.filter((w) => w.type.toLowerCase() === 'task').map((w) => ({ id: w.id, title: w.title, state: w.state }));
  }

  private checkTasks(tasks: FlowTask[], prMode: PrMode): void {
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos);
    for (const t of tasks) {
      if (!repos.some((r) => r.name === t.repo)) {
        throw new Error(`Repository "${t.repo}" of #${t.id} is not configured in Settings.`);
      }
    }
    if (prMode === 'single' && new Set(tasks.map((t) => t.repo)).size > 1) {
      throw new Error('One pull request needs all tasks in the same repository; use a pull request per task.');
    }
  }

  /**
   * Changes the tasks (add, remove, reorder) and the pull request mode of a flow, also while it runs.
   * Steps that already started keep their state; steps of removed tasks are dropped unless an agent works on them.
   */
  async edit(id: string, input: { tasks: FlowTask[]; prMode?: PrMode }): Promise<Flow> {
    const f = this.getOrThrow(id);
    if (f.pr) {
      throw new Error('This flow watches a pull request: it has no tasks to edit.');
    }
    const prMode: PrMode = input.prMode === 'single' ? 'single' : input.prMode === 'per-task' ? 'per-task' : (f.prMode ?? 'per-task');
    const tasks = input.tasks.filter((t, i, all) => all.findIndex((x) => x.id === t.id) === i);
    this.checkTasks(tasks, prMode);
    const template = templateOf(f);
    if (!tasks.length && template.some((s) => s.scope === 'each-task')) {
      throw new Error('Keep at least one task.');
    }
    if (f.steps.some((s) => s.state?.fix && !TERMINAL_STEPS.includes(s.status))) {
      throw new Error('A fix cycle of the technical test is open: finish or skip its steps before editing the tasks.');
    }
    if (prMode === 'per-task' && f.prMode === 'single' && f.steps.some((s) => s.kind === 'implement' && s.status === 'done' && s.state?.shared)) {
      throw new Error('Some tasks were already coded on the story branch: keep one pull request for the story.');
    }
    const existing = new Map(f.steps.map((s) => [stepKey(s), s]));
    const next = expandTemplate(template, tasks, f.story.id, prMode).map((d) => existing.get(stepKey(d)) ?? d);
    const dropped = f.steps.filter((s) => !next.includes(s) && !TERMINAL_STEPS.includes(s.status));
    const busy = dropped.find((s) => s.status === 'running');
    if (busy) {
      throw new Error(`"${busy.title}" is running: stop or skip it before removing it.`);
    }
    for (const s of dropped) {
      await this.stopRuns(s);
    }
    const before = f.tasks.map((t) => t.id);
    const added = tasks.filter((t) => !before.includes(t.id)).map((t) => `#${t.id}`);
    const removed = f.tasks.filter((t) => !tasks.some((x) => x.id === t.id)).map((t) => `#${t.id}`);
    // Finished steps stay visible, first: the engine only looks for the first unfinished step.
    f.steps = [...f.steps.filter((s) => !next.includes(s) && TERMINAL_STEPS.includes(s.status)), ...next];
    f.tasks = tasks;
    f.template = template;
    const modeChanged = prMode !== (f.prMode ?? 'per-task');
    f.prMode = prMode;
    const changes = [
      added.length ? `added ${added.join(', ')}` : '',
      removed.length ? `removed ${removed.join(', ')}` : '',
      modeChanged ? (prMode === 'single' ? 'switched to one pull request for the story' : 'switched to a pull request per task') : '',
    ].filter(Boolean);
    this.log(f, changes.length ? `Edited: ${changes.join('; ')}.` : 'Edited: task order updated.');
    const open = f.steps.filter((s) => !TERMINAL_STEPS.includes(s.status));
    if ((f.status === 'done' && open.length) || (f.status === 'attention' && !open.some((s) => s.status === 'attention' || s.status === 'failed'))) {
      f.status = 'running';
    }
    this.save(f);
    this.kick();
    return f;
  }

  delete(id: string): void {
    const f = this.getOrThrow(id);
    if (f.status === 'running' || f.status === 'attention') {
      throw new Error('Stop the flow before deleting it.');
    }
    dbRun('DELETE FROM flows WHERE id = ?', id);
    bus.publish('flow', { id, deleted: true });
  }

  // ---------- user actions ----------

  update(id: string, patch: { autopilot?: boolean; autoMerge?: boolean; model?: string }): Flow {
    const f = this.getOrThrow(id);
    if (patch.autopilot !== undefined && patch.autopilot !== f.autopilot) {
      f.autopilot = patch.autopilot;
      this.log(f, `Auto-pilot turned ${f.autopilot ? 'on' : 'off'}.`);
    }
    if (patch.autoMerge !== undefined && patch.autoMerge !== f.autoMerge) {
      f.autoMerge = patch.autoMerge;
      this.log(f, `Auto-merge turned ${f.autoMerge ? 'on' : 'off'}.`);
    }
    if (patch.model !== undefined) {
      f.model = patch.model || undefined;
    }
    this.save(f);
    this.kick();
    return f;
  }

  pause(id: string): Flow {
    const f = this.getOrThrow(id);
    if (f.status === 'running' || f.status === 'attention') {
      f.status = 'paused';
      this.log(f, 'Paused: no new step starts; a running agent finishes its current job.');
    }
    return this.save(f);
  }

  resume(id: string): Flow {
    const f = this.getOrThrow(id);
    if (f.status === 'paused' || f.status === 'attention' || f.status === 'failed') {
      f.status = 'running';
      this.log(f, 'Resumed.');
    }
    this.save(f);
    this.kick();
    return f;
  }

  async stop(id: string): Promise<Flow> {
    const f = this.getOrThrow(id);
    for (const s of f.steps.filter((x) => x.status === 'running' || x.status === 'waiting')) {
      await this.stopRuns(s);
      s.status = 'pending';
      s.detail = 'Stopped';
    }
    f.status = 'stopped';
    this.log(f, 'Stopped.', 'warn');
    return this.save(f);
  }

  async stepAction(id: string, stepId: string, action: 'skip' | 'retry' | 'remove' | 'continue' | 'merge' | 'set-pr', value?: string): Promise<Flow> {
    const f = this.getOrThrow(id);
    const s = f.steps.find((x) => x.id === stepId);
    if (!s) {
      throw Object.assign(new Error('Step not found.'), { statusCode: 404 });
    }
    const was = s.status;
    switch (action) {
      case 'skip':
        await this.stopRuns(s);
        this.finish(s, 'skipped', 'Skipped by you');
        this.log(f, `Skipped "${s.title}".`, 'warn');
        break;
      case 'remove':
        if (s.status !== 'pending') {
          throw new Error('Only steps that have not started can be removed; skip it instead.');
        }
        f.steps = f.steps.filter((x) => x.id !== stepId);
        this.log(f, `Removed "${s.title}".`, 'warn');
        break;
      case 'retry':
        await this.stopRuns(s);
        Object.assign(s, { status: 'pending', detail: undefined, error: undefined, endedAt: undefined, runIds: [], deploymentIds: undefined, state: { ...s.state, autopilotRun: undefined, attempts: undefined, restarts: undefined, syncedSha: undefined, queued: undefined, findings: undefined, stuck: undefined, autopilotEndedAt: undefined } });
        this.log(f, `Retrying "${s.title}".`);
        break;
      case 'continue':
        this.finish(s, 'done', 'Marked done by you');
        this.log(f, `"${s.title}" marked done.`);
        break;
      case 'merge': {
        const ref = s.prUrl ? parsePrUrl(s.prUrl) : undefined;
        if (!ref) {
          throw new Error('No GitHub pull request on this step.');
        }
        const pr = await prState(ref);
        if (pr.inMergeQueue) {
          throw new Error('The pull request is already in the merge queue; GitHub merges it when the queue checks pass.');
        }
        const merged = await mergePr(pr);
        if ('queued' in merged) {
          s.state = { ...s.state, queued: true, repo: `${ref.owner}/${ref.repo}` };
          s.status = 'waiting';
          s.error = undefined;
          s.detail = 'In the merge queue: GitHub merges it when the queue checks pass.';
          this.log(f, `Added ${s.prUrl} to the merge queue.`);
          break;
        }
        s.state = { ...s.state, mergeCommit: merged.sha, repo: `${ref.owner}/${ref.repo}` };
        this.finish(s, 'done', `Merged by you (${merged.sha.slice(0, 7)})`);
        this.log(f, `Merged ${s.prUrl}.`);
        break;
      }
      case 'set-pr':
        if (f.pr) {
          throw new Error('This flow watches one pull request; start another flow for a different one.');
        }
        if (!value || !/^https:\/\/(github\.com|dev\.azure\.com)\//i.test(value)) {
          throw new Error('Paste the pull request URL (github.com or dev.azure.com).');
        }
        for (const x of f.steps.filter((y) => y.taskId === s.taskId && ['implement', 'open-pr', 'pr-review', 'merge'].includes(y.kind))) {
          x.prUrl = value.trim();
        }
        if (s.kind === 'implement' || s.kind === 'open-pr') {
          await this.stopRuns(s);
          this.finish(s, 'done', 'Pull request set by you');
        } else if (s.status === 'attention') {
          s.status = 'running';
          s.error = undefined;
        }
        this.log(f, `Pull request of #${s.taskId} set to ${value}.`);
        break;
    }
    if (was !== 'done' && s.status === 'done') {
      await this.onStepDone(f, s);
    }
    if (f.status === 'attention' && action !== 'remove') {
      f.status = 'running';
    }
    this.save(f);
    this.kick();
    return f;
  }

  private async stopRuns(s: FlowStep): Promise<void> {
    for (const runId of s.runIds) {
      const r = runs.get(runId);
      if (r && ACTIVE.includes(r.status)) {
        await runs.stop(runId);
      }
    }
  }

  private finish(s: FlowStep, status: FlowStep['status'], detail?: string): void {
    s.status = status;
    s.detail = detail;
    s.endedAt = Date.now();
    s.progress = undefined;
  }

  // ---------- engine ----------

  private kick(delayMs = 200): void {
    setTimeout(() => void this.tick(), delayMs).unref();
  }

  private async tick(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.again = false;
        for (const f of all<Row>("SELECT * FROM flows WHERE status = 'attention'").map(toFlow)) {
          await this.recheck(f);
        }
        for (const f of all<Row>("SELECT * FROM flows WHERE status = 'running'").map(toFlow)) {
          await this.advance(f);
        }
      } while (this.again && !this.stopped);
    } finally {
      this.ticking = false;
    }
  }

  /** A pull request step that needs you continues by itself once its PR was merged outside the flow, or its stuck checks are green again. */
  private async recheck(f: Flow): Promise<void> {
    const s = f.steps.find((x) => !TERMINAL_STEPS.includes(x.status));
    if (!s || s.status !== 'attention' || (s.kind !== 'pr-review' && s.kind !== 'merge') || Date.now() - (this.rechecked.get(f.id) ?? 0) < RECHECK_MS) {
      return;
    }
    this.rechecked.set(f.id, Date.now());
    const url = this.prOf(f, s);
    const ref = url ? parsePrUrl(url) : undefined;
    if (!ref) {
      return;
    }
    let pr: PrState;
    try {
      pr = await prState(ref);
    } catch {
      return;
    }
    const green = s.state?.stuck === true && pr.state === 'OPEN' && pr.checks === 'SUCCESS' && pr.mergeable !== 'CONFLICTING';
    if (pr.state !== 'MERGED' && !green) {
      return;
    }
    // Re-read: the user may have acted on the flow meanwhile.
    const latest = this.get(f.id);
    const step = latest?.status === 'attention' ? latest.steps.find((x) => x.id === s.id && x.status === 'attention') : undefined;
    if (!latest || !step) {
      return;
    }
    Object.assign(step, { status: 'running', error: undefined, state: { ...step.state, stuck: undefined } });
    latest.status = 'running';
    this.log(latest, pr.state === 'MERGED' ? `${url} was merged outside the flow: continuing.` : `The checks of ${url} are green again: continuing.`);
    this.save(latest);
    this.again = true;
  }

  /** Flows made before process tasks were recognized: their coding steps are stopped and replaced by the test or deploy step. */
  private async fixProcessTasks(f: Flow): Promise<boolean> {
    const process = new Set(f.tasks.filter((t) => isProcessTask(t.title)).map((t) => t.id));
    const wrong = f.steps.filter((s) => s.taskId !== undefined && process.has(s.taskId) && CODING_KINDS.includes(s.kind));
    if (!wrong.length) {
      return false;
    }
    for (const s of wrong) {
      await this.stopRuns(s);
    }
    const existing = new Map(f.steps.filter((s) => !wrong.includes(s)).map((s) => [stepKey(s), s]));
    const next = expandTemplate(templateOf(f), f.tasks, f.story.id, f.prMode ?? 'per-task').map((d) => existing.get(stepKey(d)) ?? d);
    f.steps = [...f.steps.filter((s) => !next.includes(s) && !wrong.includes(s) && TERMINAL_STEPS.includes(s.status)), ...next];
    const titles = f.tasks.filter((t) => process.has(t.id)).map((t) => `#${t.id} ${t.title}`);
    this.log(f, `${titles.join(', ')}: not coded; the flow's test and deploy steps cover ${titles.length > 1 ? 'them' : 'it'}.`, 'warn');

    return true;
  }

  /** A test or deploy step starting: its process task (Technical test, Deploy to stg...) is picked up, and closed when the step is done. */
  private async bindProcessTask(f: Flow, s: FlowStep): Promise<void> {
    if (!PROCESS_KINDS.includes(s.kind) || s.state?.workItemId !== undefined) {
      return;
    }
    const own = f.tasks.find((t) => t.id === s.taskId && isProcessTask(t.title));
    if (own) {
      s.state = { ...s.state, workItemId: own.id, workItemTitle: own.title };
      await this.pickUp(f, own.id);

      return;
    }
    if (s.taskId !== f.story.id) {
      return;
    }
    try {
      const children = await runs.workItemChildren(this.area(f), f.story.id);
      const task = children.find((w) => w.type.toLowerCase() === 'task' && processStepOf(w.title) === s.kind);
      if (!task) {
        return;
      }
      s.state = { ...s.state, workItemId: task.id, workItemTitle: task.title };
      this.log(f, `"${s.title}" covers #${task.id} ${task.title}.`);
      await this.pickUp(f, task.id);
    } catch (e) {
      this.log(f, `Could not find the process task of "${s.title}": ${errorMessage(e)}`, 'warn');
    }
  }

  private async advance(f: Flow): Promise<void> {
    const before = JSON.stringify(f.steps);
    const step = f.steps.find((s) => !TERMINAL_STEPS.includes(s.status));
    if (!step) {
      f.status = 'done';
      this.log(f, 'All steps are done.');
      this.notify(f, 'flow', `${f.name}: flow done`, 'Every step of the flow is done.');
      this.save(f);
      return;
    }
    try {
      const was = step.status;
      if (step.status === 'pending') {
        step.startedAt = Date.now();
        step.status = 'running';
        step.error = undefined;
        this.log(f, `Started "${step.title}".`);
        if (!f.storyPickedUp) {
          f.storyPickedUp = true;
          await this.pickUp(f, f.story.id);
        }
        await this.bindProcessTask(f, step);
      }
      if (step.status !== 'failed' && step.status !== 'attention') {
        await this.handlers[step.kind](f, step);
      }
      if (was !== 'done' && step.status === 'done') {
        await this.onStepDone(f, step);
      }
    } catch (e) {
      step.status = 'attention';
      step.error = errorMessage(e);
    }
    if (step.status === 'attention' || step.status === 'failed') {
      f.status = 'attention';
      this.log(f, `"${step.title}" needs you: ${step.error ?? step.detail ?? ''}`, 'warn');
      this.notify(f, 'agentInput', `${f.name}: ${step.title} needs you`, step.error ?? step.detail ?? '');
    }
    if (TERMINAL_STEPS.includes(step.status)) {
      // Start the next step (e.g. check the new pull request) without waiting for the timer.
      this.again = true;
    }
    if (JSON.stringify(f.steps) !== before || f.status !== 'running') {
      // Keep what the user changed while this tick ran: toggles, edits of the tasks and steps.
      const latest = this.get(f.id);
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
      this.save(f);
    }
  }

  /**
   * Keeps the task's Azure DevOps state in step with the flow: in review once its own pull request is open,
   * closed once its work is finished (merged, reviewed when there is no merge step, or coded on the story branch).
   */
  private async onStepDone(f: Flow, s: FlowStep): Promise<void> {
    const processTask = s.state?.workItemId as number | undefined;
    if (processTask !== undefined) {
      await this.moveTask(f, processTask, 'closed');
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
      await this.moveTask(f, s.taskId, target);
    }
  }

  private async moveTask(f: Flow, taskId: number, target: 'review' | 'closed'): Promise<void> {
    try {
      const area = this.area(f);
      const wi = await runs.workItem(area, taskId);
      if (!wi) {
        throw new Error('work item not found');
      }
      const fields = progressFields(wi, await runs.workItemStates(area, wi.type), target, area.stateAfterPullRequest);
      if (!fields.state) {
        return;
      }
      await runs.updateWorkItem(area, taskId, fields);
      this.log(f, `#${taskId} moved to ${fields.state}${target === 'closed' ? ' (remaining work 0)' : ''}.`);
    } catch (e) {
      this.log(f, `Could not move #${taskId} to ${target === 'closed' ? 'Closed' : 'review'}: ${errorMessage(e)}`, 'warn');
    }
  }

  /** Picking a task up: Active (the in-progress state of its type) and assigned to you; done or resolved tasks keep their state. */
  private async pickUp(f: Flow, taskId: number): Promise<void> {
    const area = this.area(f);
    try {
      const [wi, team] = await Promise.all([runs.workItem(area, taskId), runs.teamMembers(area)]);
      if (!wi) {
        throw new Error('work item not found');
      }
      const fields = pickUpFields(wi, await runs.workItemStates(area, wi.type), team.me);
      if (Object.keys(fields).length) {
        await runs.updateWorkItem(area, taskId, fields);
      }
      this.log(
        f,
        `#${taskId} picked up: ${fields.state ? `state ${fields.state}` : `state stays ${wi.state}`}, ${team.me ? `assigned to ${team.me.name}` : 'assignee unchanged (could not tell who you are)'}.`,
        team.me ? 'info' : 'warn',
      );
    } catch (e) {
      this.log(f, `Could not set #${taskId} to Active and assign it to you: ${errorMessage(e)}`, 'warn');
    }
  }

  private area(f: Flow): TrackerArea {
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas);
    const a = areas.find((x) => x.name === f.area) ?? areas.find((x) => x.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
    if (!a) {
      throw new Error('Configure an Azure DevOps area in Settings.');
    }
    return a;
  }

  /** Azure DevOps links of the story and of every task the flow has steps for. */
  workItemUrls(f: Flow): Record<number, string> {
    let area: TrackerArea;
    try {
      area = this.area(f);
    } catch {
      return {};
    }
    const base = `https://dev.azure.com/${encodeURIComponent(area.organization)}/${encodeURIComponent(area.project)}/_workitems/edit`;
    const ids = new Set([f.story.id, ...f.tasks.map((t) => t.id), ...f.steps.map((s) => s.taskId).filter((id): id is number => id !== undefined)]);
    ids.delete(0);

    return Object.fromEntries([...ids].map((id) => [id, `${base}/${id}`]));
  }

  private repo(f: Flow, taskId?: number): RepoConfig {
    if (f.pr) {
      return f.pr.repo;
    }
    const name = f.tasks.find((t) => t.id === taskId)?.repo ?? f.fixes?.find((x) => x.taskId === taskId)?.repo ?? f.tasks[0]?.repo;
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === name);
    if (!repo) {
      throw new Error(`Repository "${name}" is not configured in Settings.`);
    }
    return repo;
  }

  /** Follows an agent run of the step; returns it once it ended. */
  private followRun(s: FlowStep, runId: string | undefined): Run | undefined {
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
      this.kick();
      return undefined;
    }
    return r;
  }

  private prOf(f: Flow, s: FlowStep): string | undefined {
    return s.prUrl ?? f.steps.find((x) => x.taskId === s.taskId && x.prUrl)?.prUrl;
  }

  /** Merge results of the tasks a story or process step covers (or of its own task). */
  private merged(f: Flow, s: FlowStep): { repo: string; commit: string; taskId?: number }[] {
    const wholeStory = s.taskId === f.story.id || f.tasks.some((t) => t.id === s.taskId && isProcessTask(t.title));
    const scope = wholeStory ? f.steps : f.steps.filter((x) => x.taskId === s.taskId);
    return scope
      .filter((x) => x.kind === 'merge' && typeof x.state?.mergeCommit === 'string' && typeof x.state?.repo === 'string')
      .map((x) => ({ repo: x.state!.repo as string, commit: x.state!.mergeCommit as string, taskId: x.taskId }));
  }

  private readonly handlers: Record<StepKind, (f: Flow, s: FlowStep) => Promise<void>> = {
    implement: async (f, s) => {
      if (!s.runIds.length) {
        await this.pickUp(f, s.taskId!);
        // A fix cycle always gets its own pull request, also when the tasks share one.
        const shared = f.prMode === 'single' && !s.state?.fix;
        const run = await runs.startImplement(this.area(f), s.taskId!, this.repo(f, s.taskId), 'container', f.model, shared ? { storyId: f.story.id } : undefined);
        s.runIds.push(run.id);
        s.state = { ...s.state, shared: shared || undefined };
        s.detail = shared ? `Copilot is coding on the story branch #${f.story.id}` : 'Copilot is coding';
        return;
      }
      const r = this.followRun(s, s.runIds[s.runIds.length - 1]);
      if (!r) {
        return;
      }
      if (r.status !== 'done') {
        s.status = 'attention';
        s.error = `The implement run ${r.status}${r.meta.error ? `: ${r.meta.error}` : ''}. Retry, or set the pull request yourself.`;
        return;
      }
      if (s.state?.shared) {
        this.finish(s, 'done', `Coded and pushed to ${r.meta.branch ?? `#${f.story.id}`}; the pull request opens when every task is coded.`);
        this.log(f, `#${s.taskId}: pushed to ${r.meta.branch ?? 'the story branch'}.`);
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
      this.finish(s, 'done', `Pull request opened: ${r.meta.prUrl}`);
      this.log(f, `#${s.taskId}: pull request ${r.meta.prUrl}.`);
    },

    'open-pr': async (f, s) => {
      if (!s.runIds.length) {
        const coded = f.steps.filter((x) => x.kind === 'implement' && x.status === 'done' && x.state?.shared).map((x) => x.taskId!);
        if (!coded.length) {
          s.status = 'attention';
          s.error = 'No task was coded on the story branch. Skip this step, or set the pull request yourself.';
          return;
        }
        const run = await runs.startPublish(this.area(f), f.story.id, coded, this.repo(f, coded[0]), f.model);
        s.runIds.push(run.id);
        s.detail = `Opening one pull request for ${coded.map((id) => `#${id}`).join(', ')}`;
        return;
      }
      const r = this.followRun(s, s.runIds[s.runIds.length - 1]);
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
      this.finish(s, 'done', `Pull request opened: ${r.meta.prUrl}`);
      this.log(f, `Story #${f.story.id}: pull request ${r.meta.prUrl}.`);
    },

    'pr-review': async (f, s) => {
      const url = this.prOf(f, s);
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
        const r = this.followRun(s, attempt);
        if (!r) {
          return;
        }
        s.state = { ...s.state, autopilotRun: undefined, autopilotEndedAt: Date.now() };
        if (r.status !== 'done') {
          s.status = 'attention';
          s.error = `Auto-pilot run ${r.status}${r.meta.error ? `: ${r.meta.error}` : ''}.`;
          return;
        }
        this.log(f, `Auto-pilot finished on ${url}.`);
      }
      const pr = await prState(ref);
      if (pr.state === 'MERGED') {
        this.finish(s, 'done', 'Merged');
        return;
      }
      if (pr.state === 'CLOSED') {
        s.status = 'attention';
        s.error = 'The pull request was closed without merging.';
        return;
      }
      s.progress = await this.prLive(ref, pr);
      if (f.autopilot) {
        // Fixed threads stay open until resolved, which would block the merge.
        const handled = new Set(Object.keys((s.state?.attempts as Record<string, number>) ?? {}));
        for (const t of threadsToResolve(pr, handled)) {
          await resolveThread(t.id);
          t.resolved = true;
          this.log(f, `Auto-pilot resolved the fixed review thread on ${t.path ?? 'the pull request'} of ${url}.`);
        }
      }
      if (pr.mergeable === 'UNKNOWN') {
        // GitHub computes mergeability in the background: look again soon.
        this.kick(5_000);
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
          { workItemId: s.taskId, areaName: f.area, repo: this.repo(f, s.taskId), branch: pr.headBranch, prUrl: pr.url, prompt: autopilotPrompt(pr, fixable, s.taskId, problems, answerable), model: f.model },
          async () => this.kick(),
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
        this.log(f, `Auto-pilot started on ${what} of ${url}.`);
        return;
      }
      const blockers = mergeBlockers(pr);
      if (!blockers.length) {
        this.finish(s, 'done', 'Approved, checks green, no open thread');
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
      const url = this.prOf(f, s);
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
        this.finish(s, 'done', `Merged (${pr.mergeCommit?.slice(0, 7) ?? '?'})`);
        return;
      }
      if (pr.state === 'CLOSED') {
        s.status = 'attention';
        s.error = 'The pull request was closed without merging.';
        return;
      }
      s.progress = await this.prLive(ref, pr);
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
        this.log(f, `${url}: ${what}; back to PR review for the auto-pilot.`);
        this.kick();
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
          this.notify(f, 'prReady', `${f.name}: ready to merge`, url);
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
        this.log(f, `Added ${url} to the merge queue.`);
        return;
      }
      s.state = { ...s.state, mergeCommit: merged.sha, repo };
      this.finish(s, 'done', `Auto-merged (${merged.sha.slice(0, 7)})`);
      this.log(f, `Auto-merged ${url}.`);
    },

    'wait-dev': async (f, s) => {
      const merged = this.merged(f, s);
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
        const targets = await this.commitComponents(s, m.repo, m.commit);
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
      this.finish(s, 'done', `On dev: ${done.join(', ')}`);
    },

    'test-local': async (f, s) => this.testStep(f, s, 'local'),
    'technical-test': async (f, s) => this.testStep(f, s, 'dev'),
    'deploy-stg': async (f, s) => this.deployStep(f, s, 'stg'),
    'deploy-prd': async (f, s) => this.deployStep(f, s, 'prd'),

    approval: async (_f, s) => {
      s.status = 'waiting';
      s.detail = 'Waiting for you: click Continue when ready.';
    },
  };

  private async testStep(f: Flow, s: FlowStep, environment: 'dev' | 'local'): Promise<void> {
    if (!s.runIds.length) {
      const fix = f.fixes?.find((x) => x.cycle === s.state?.fix);
      const retest = fix && { cycle: fix.cycle, findings: fix.findings, pageUrl: fix.pageUrl, fixPrUrl: f.steps.find((x) => x.taskId === fix.taskId && x.prUrl)?.prUrl };
      // The tester documents the Technical test task when the story has one.
      const run = await runs.startTest(this.area(f), (s.state?.workItemId as number | undefined) ?? s.taskId!, environment, this.repo(f, s.taskId), retest);
      s.runIds.push(run.id);
      s.detail = retest ? `Re-testing ${retest.findings.length} finding(s)` : 'Testing';
      return;
    }
    const r = this.followRun(s, s.runIds[s.runIds.length - 1]);
    if (!r) {
      return;
    }
    if (r.status === 'done' && r.meta.outcome === 'passed') {
      this.finish(s, 'done', r.meta.summary?.slice(0, 200) ?? 'Passed');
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
  async decideFindings(id: string, stepId: string, input: { decisions: FindingDecision[]; repo?: string }): Promise<Flow> {
    const f = this.getOrThrow(id);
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
    const area = this.area(f);
    const pageUrl = s.state?.pageUrl as string | undefined;
    if (accept.length) {
      await runs.addWorkItemComment(area, f.story.id, acceptedHtml(accept, pageUrl));
      s.state = { ...s.state, accepted: [...((s.state?.accepted as unknown[]) ?? []), ...accept] };
      this.log(f, `Accepted ${accept.map((a) => a.id).join(', ')} of "${s.title}" without a fix (reason recorded on #${f.story.id}).`, 'warn');
    }
    if (!fix.length) {
      this.finish(s, 'done', `Passed with ${accept.length} accepted finding(s)`);
      s.error = undefined;
      await this.onStepDone(f, s);
    } else {
      const story = await runs.workItem(area, f.story.id);
      if (!story) {
        throw new Error(`Story #${f.story.id} not found.`);
      }
      const repo = input.repo ?? this.repo(f, s.taskId).name;
      const taskId = await runs.createChildTask(area, story, `Fix technical test findings (${cycle})`, fixTaskHtml(fix, pageUrl, cycle));
      f.fixes = [...(f.fixes ?? []), { cycle, taskId, repo, findings: fix, pageUrl }];
      f.steps.splice(f.steps.indexOf(s) + 1, 0, ...fixCycleSteps(templateOf(f), s, taskId, cycle));
      // Not onStepDone: the Technical test task stays open until the re-test passes.
      this.finish(s, 'done', `${fix.length} finding(s) sent to fix cycle ${cycle} (#${taskId})${accept.length ? `, ${accept.length} accepted` : ''}`);
      s.error = undefined;
      this.log(f, `Fix cycle ${cycle}: created #${taskId} in ${repo} for ${fix.map((x) => x.id).join(', ')}.`);
    }
    if (f.status === 'attention') {
      f.status = 'running';
    }
    this.save(f);
    this.kick();

    return f;
  }

  /** Where the pull request's checks or merge queue stand, with the job step or pipeline stage of running checks. */
  private async prLive(ref: PrRef, pr: PrState): Promise<FlowStep['progress']> {
    const locate = async (c: CheckInfo): Promise<string | undefined> => (c.actionsJobId ? actionsJobStep(ref, c.actionsJobId) : c.url ? pipelinePositionOf(c.url) : undefined);
    try {
      return await prProgress(pr, locate);
    } catch {
      return undefined;
    }
  }

  /** Components to release and the tag the flow's work produced on each, as the Deploy button finds them. */
  private async releaseTargets(f: Flow, s: FlowStep, env: 'stg' | 'prd', workItemId: number): Promise<{ targets: { component: string; taskTag?: string; repo?: string }[] } | { wait: string } | { attention: string }> {
    const merged = this.merged(f, s);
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
      const targets = await this.commitComponents(s, m.repo, m.commit);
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
  private async commitComponents(s: FlowStep, repo: string, commit: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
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

  private async deployStep(f: Flow, s: FlowStep, env: 'stg' | 'prd'): Promise<void> {
    if (!s.deploymentIds?.length) {
      const workItemId = (s.state?.workItemId as number | undefined) ?? f.story.id;
      const workItemTitle = (s.state?.workItemTitle as string | undefined) ?? f.tasks.find((t) => t.id === workItemId)?.title ?? f.story.title;
      const plan = await this.releaseTargets(f, s, env, workItemId);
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
          this.log(f, `Following the ${env} deployment of ${t.component} ${active.releaseTag}.`);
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
        this.log(f, `Started the ${env} deployment of ${t.component} ${d.releaseTag}${t.taskTag ? ` (task tag ${t.taskTag})` : ''}.`);
      }
      if (waiting.length && !ids.length) {
        s.status = 'waiting';
        s.detail = waiting.join('; ');
        return;
      }
      if (!ids.length) {
        this.finish(s, 'done', already.join('; '));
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
      this.finish(s, 'done', list.map((d) => `${d.component} ${d.releaseTag} deployed`).join(', '));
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
        this.notify(f, 'prReady', `${f.name}: release PR ready to merge`, ready.map((d) => d.component).join(', '));
      }
      s.status = 'waiting';
      s.detail = `Ready to merge: ${ready.map((d) => d.component).join(', ')} (Deployments page)`;
      return;
    }
    s.status = list.some((d) => d.status === 'awaiting-approval') ? 'waiting' : 'running';
    s.detail = list.map((d) => `${d.component}: ${d.status === 'awaiting-approval' ? 'waiting for approvals' : d.status === 'merged' ? 'rolling out' : 'pipeline running'}`).join('; ');
  }

  init(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.migrateProcessTasks().finally(() => this.kick());
    bus.on('event', (e: { topic: string; data: unknown }) => {
      // A run or deployment of a flow changed: move the flow without waiting for the timer.
      if (e.topic === 'deploy' || (e.topic === 'run' && (e.data as { snapshot?: { status?: string } }).snapshot?.status && !ACTIVE.includes((e.data as { snapshot: { status: Run['status'] } }).snapshot.status))) {
        this.kick();
      }
    });
  }

  private async migrateProcessTasks(): Promise<void> {
    for (const f of all<Row>("SELECT * FROM flows WHERE status IN ('running', 'attention', 'paused')").map(toFlow)) {
      try {
        if (!(await this.fixProcessTasks(f))) {
          continue;
        }
        // The flow waited on a coding step of a process task: it can go on.
        if (f.status === 'attention' && !f.steps.some((s) => s.status === 'attention' || s.status === 'failed')) {
          f.status = 'running';
        }
        this.save(f);
      } catch (e) {
        console.warn(`Could not fix the process tasks of flow ${f.id}: ${errorMessage(e)}`);
      }
    }
  }

  shutdown(): void {
    // Runs ended by the shutdown must not be restarted by this process.
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
  }
}

export const flows = new FlowService();
