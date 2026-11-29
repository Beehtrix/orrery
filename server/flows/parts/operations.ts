import { isNotStarted } from '../../trackers/common.js';
import { runs } from '../../runs/manager.js';
import { defaults, type RepoConfig, settings } from '../../settings.js';
import { newId } from '../../util.js';
import { mergePr, parsePrUrl, prState } from '../github.js';
import {
  type Flow,
  type FlowStep,
  type FlowTask,
  type PrMode,
  type StepKind,
  type StepScope,
  TERMINAL_STEPS,
  expandTemplate,
  stepKey,
  templateOf,
} from '../types.js';
import { FlowService } from "../service.js";

export function create(self: FlowService, input: {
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
    const existing = self.storyFlows().find((x) => x.storyId === input.story.id);
    if (existing) {
      throw Object.assign(new Error(`#${input.story.id} already has a flow (${existing.status}): open it, or delete it to start over.`), { statusCode: 409 });
    }
    self.checkTasks(input.tasks, prMode);
    if (!input.tasks.length && (input.steps ?? []).some((s) => s.scope === 'each-task')) {
      throw new Error('Pick at least one task.');
    }
    const template = input.steps?.length ? { id: undefined, steps: input.steps } : self.templates().find((t) => t.id === input.templateId);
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
    self.log(
      f,
      `Flow started with ${f.steps.length} steps (${prMode === 'single' ? 'one pull request for the story' : 'a pull request per task'}, auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}).`,
    );
    self.save(f);
    self.kick();
    return f;
  }

/** Starts a flow for a story nobody started yet (New, Approved, To Do, Open...), and sets it in progress and assigned to you. */
export async function start(self: FlowService, input: Parameters<FlowService['create']>[0]): Promise<Flow> {
    const area = self.area({ area: input.area } as Flow);
    const story = await runs.workItem(area, input.story.id);
    if (!story) {
      throw new Error(`#${input.story.id} not found.`);
    }
    if (!isNotStarted(story.state, await runs.workItemStates(area, story.type).catch(() => []))) {
      throw new Error(`#${input.story.id} is ${story.state}: a flow only starts on a story whose work has not started yet.`);
    }
    const f = self.create(input);
    await self.pickUp(f, story.id);
    self.save(f);

    return f;
  }

/**
 * Takes over a GitHub pull request opened outside Orrery: the auto-pilot handles its checks, conflicts and comments
 * until it is ready to merge, then it is merged by you (or by auto-merge). No work item is changed.
 */
export async function adoptPr(self: FlowService, input: { url: string; autopilot: boolean; autoMerge: boolean; model?: string }): Promise<Flow> {
    const ref = parsePrUrl(input.url);
    if (!ref) {
      throw new Error('Paste a GitHub pull request URL (https://github.com/owner/repo/pull/123).');
    }
    const pr = await prState(ref);
    if (pr.state !== 'OPEN') {
      throw new Error(`The pull request is ${pr.state.toLowerCase()}.`);
    }
    const open = self.list(500).find((x) => x.pr?.url === pr.url && !['done', 'stopped'].includes(x.status));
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
    self.log(
      f,
      `Watching ${pr.url} (${configured ? `repository ${repo.name}` : `${slug}, not in Settings > Repositories`}; auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}).`,
    );
    self.save(f);
    self.kick();

    return f;
  }

/** Tasks of the flow's story, for adding tasks while editing. */
export async function storyTasks(self: FlowService, id: string): Promise<{ id: number; title: string; state: string }[]> {
    const f = self.getOrThrow(id);
    const children = await runs.workItemChildren(self.area(f), f.story.id);

    return children.filter((w) => w.type.toLowerCase() === 'task').map((w) => ({ id: w.id, title: w.title, state: w.state }));
  }

export function checkTasks(self: FlowService, tasks: FlowTask[], prMode: PrMode): void {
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
export async function edit(self: FlowService, id: string, input: { tasks: FlowTask[]; prMode?: PrMode }): Promise<Flow> {
    const f = self.getOrThrow(id);
    if (f.pr) {
      throw new Error('This flow watches a pull request: it has no tasks to edit.');
    }
    const prMode: PrMode = input.prMode === 'single' ? 'single' : input.prMode === 'per-task' ? 'per-task' : (f.prMode ?? 'per-task');
    const tasks = input.tasks.filter((t, i, all) => all.findIndex((x) => x.id === t.id) === i);
    self.checkTasks(tasks, prMode);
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
      await self.stopRuns(s);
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
    self.log(f, changes.length ? `Edited: ${changes.join('; ')}.` : 'Edited: task order updated.');
    const open = f.steps.filter((s) => !TERMINAL_STEPS.includes(s.status));
    if ((f.status === 'done' && open.length) || (f.status === 'attention' && !open.some((s) => s.status === 'attention' || s.status === 'failed'))) {
      f.status = 'running';
    }
    self.save(f);
    self.kick();
    return f;
  }

// ---------- user actions ----------
export function update(self: FlowService, id: string, patch: { autopilot?: boolean; autoMerge?: boolean; model?: string }): Flow {
    const f = self.getOrThrow(id);
    if (patch.autopilot !== undefined && patch.autopilot !== f.autopilot) {
      f.autopilot = patch.autopilot;
      self.log(f, `Auto-pilot turned ${f.autopilot ? 'on' : 'off'}.`);
    }
    if (patch.autoMerge !== undefined && patch.autoMerge !== f.autoMerge) {
      f.autoMerge = patch.autoMerge;
      self.log(f, `Auto-merge turned ${f.autoMerge ? 'on' : 'off'}.`);
    }
    if (patch.model !== undefined) {
      f.model = patch.model || undefined;
    }
    self.save(f);
    self.kick();
    return f;
  }

export function pause(self: FlowService, id: string): Flow {
    const f = self.getOrThrow(id);
    if (f.status === 'running' || f.status === 'attention') {
      f.status = 'paused';
      self.log(f, 'Paused: no new step starts; a running agent finishes its current job.');
    }
    return self.save(f);
  }

export function resume(self: FlowService, id: string): Flow {
    const f = self.getOrThrow(id);
    if (f.status === 'paused' || f.status === 'attention' || f.status === 'failed') {
      f.status = 'running';
      self.log(f, 'Resumed.');
    }
    self.save(f);
    self.kick();
    return f;
  }

export async function stop(self: FlowService, id: string): Promise<Flow> {
    const f = self.getOrThrow(id);
    for (const s of f.steps.filter((x) => x.status === 'running' || x.status === 'waiting')) {
      await self.stopRuns(s);
      s.status = 'pending';
      s.detail = 'Stopped';
    }
    f.status = 'stopped';
    self.log(f, 'Stopped.', 'warn');
    return self.save(f);
  }

export async function stepAction(self: FlowService, id: string, stepId: string, action: 'skip' | 'retry' | 'remove' | 'continue' | 'merge' | 'set-pr', value?: string): Promise<Flow> {
    const f = self.getOrThrow(id);
    const s = f.steps.find((x) => x.id === stepId);
    if (!s) {
      throw Object.assign(new Error('Step not found.'), { statusCode: 404 });
    }
    const was = s.status;
    switch (action) {
      case 'skip':
        await self.stopRuns(s);
        self.finish(s, 'skipped', 'Skipped by you');
        self.log(f, `Skipped "${s.title}".`, 'warn');
        break;
      case 'remove':
        if (s.status !== 'pending') {
          throw new Error('Only steps that have not started can be removed; skip it instead.');
        }
        f.steps = f.steps.filter((x) => x.id !== stepId);
        self.log(f, `Removed "${s.title}".`, 'warn');
        break;
      case 'retry':
        await self.stopRuns(s);
        Object.assign(s, { status: 'pending', detail: undefined, error: undefined, endedAt: undefined, runIds: [], deploymentIds: undefined, state: { ...s.state, autopilotRun: undefined, attempts: undefined, restarts: undefined, syncedSha: undefined, queued: undefined, findings: undefined, stuck: undefined, autopilotEndedAt: undefined } });
        self.log(f, `Retrying "${s.title}".`);
        break;
      case 'continue':
        self.finish(s, 'done', 'Marked done by you');
        self.log(f, `"${s.title}" marked done.`);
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
          self.log(f, `Added ${s.prUrl} to the merge queue.`);
          break;
        }
        s.state = { ...s.state, mergeCommit: merged.sha, repo: `${ref.owner}/${ref.repo}` };
        self.finish(s, 'done', `Merged by you (${merged.sha.slice(0, 7)})`);
        self.log(f, `Merged ${s.prUrl}.`);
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
          await self.stopRuns(s);
          self.finish(s, 'done', 'Pull request set by you');
        } else if (s.status === 'attention') {
          s.status = 'running';
          s.error = undefined;
        }
        self.log(f, `Pull request of #${s.taskId} set to ${value}.`);
        break;
    }
    if (was !== 'done' && s.status === 'done') {
      await self.onStepDone(f, s);
    }
    if (f.status === 'attention' && action !== 'remove') {
      f.status = 'running';
    }
    self.save(f);
    self.kick();
    return f;
  }
