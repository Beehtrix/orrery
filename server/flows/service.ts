import { pickUpFields } from '../trackers/assignment.js';
import { all, one, run as dbRun } from '../db.js';
import { bus, type NotificationKind, notify } from '../events.js';
import { LIVE_CONSOLE } from '../runs/prompts.js';
import { ACTIVE, type Run } from '../runs/run.js';
import { type TrackerArea, defaults, type RepoConfig, settings } from '../settings.js';
import { newId } from '../util.js';
import { AUTOPILOT_NEEDS_DECISION, AUTOPILOT_SIGNATURE, type PrComment, type PrRef, type PrState, type ReviewThread } from './github.js';
import {
  DEFAULT_TEMPLATES,
  type Flow,
  type FlowStep,
  type FlowTask,
  type FlowTemplate,
  type PrMode,
  STEP_KINDS,
  type StepKind,
  type StepScope,
} from './types.js';
import { type FindingDecision } from './findings.js';
import {
  advance,
  onStepDone,
  moveTask,
  pickUp,
  followRun,
  prOf,
  merged,
  handlers,
  testStep,
  decideFindings,
  prLive,
  releaseTargets,
  commitComponents,
  deployStep,
  stopRuns,
  finish,
} from './parts/steps.js';
import { create, start, adoptPr, storyTasks, checkTasks, edit, update, pause, resume, stop, stepAction } from './parts/operations.js';
import { tick, recheck, fixProcessTasks, bindProcessTask, migrateProcessTasks } from './parts/upkeep.js';

const TICK_MS = 20_000;
/** Auto-pilot attempts per review thread before asking the human. */
export const MAX_FIX_ATTEMPTS = 3;
/** Automatic restarts of a step whose agent run was cut by an app restart. */
export const MAX_RESTARTS = 2;
/** How long failing checks may stay failing after an auto-pilot run that pushed nothing, while they re-run. */
export const CHECKS_RERUN_GRACE_MS = 5 * 60_000;
/** How often a flow that needs you looks at the pull request of its blocked step again. */
export const RECHECK_MS = 2 * 60_000;
const TEMPLATES_KEY = 'flows.templates';
export const CODING_KINDS: StepKind[] = ['implement', 'pr-review', 'merge'];
export const PROCESS_KINDS: StepKind[] = ['wait-dev', 'technical-test', 'deploy-stg', 'deploy-prd'];

export interface Row {
  id: string;
  created_at: number;
  updated_at: number;
  status: Flow['status'];
  data: string;
}

export const toFlow = (r: Row): Flow => {
  const f = JSON.parse(r.data) as Flow;
  // FA test steps of older flows: the FA test is never part of a flow.
  const kept = (s: { kind: string }): boolean => s.kind !== 'fa-test';
  return {
    ...f,
    steps: f.steps.filter(kept),
    template: f.template?.filter(kept),
    id: r.id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    status: r.status,
  };
};

export { pickUpFields };

export function autopilotPrompt(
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
      ? [
          'Read the failing checks of the pull request (GitHub MCP server: check runs and job logs of the head commit), reproduce the failure locally and fix its cause; never skip or disable tests to get green.',
        ]
      : []),
    ...(threads.length || conversation.length
      ? [
          'For each comment, make the change it asks for when it is correct. When you disagree, or it needs a human decision, do not change code for it and explain why in your reply.',
        ]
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

export function normalizeTemplate(t: { name?: string; steps?: { kind: StepKind; scope: StepScope }[] }): {
  name: string;
  steps: { kind: StepKind; scope: StepScope }[];
} {
  const name = String(t.name ?? '')
    .trim()
    .slice(0, 100);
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
  ticking = false;
  again = false;
  stopped = false;
  readonly rechecked = new Map<string, number>();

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

  getOrThrow(id: string): Flow {
    const f = this.get(id);
    if (!f) {
      throw Object.assign(new Error('Flow not found.'), { statusCode: 404 });
    }
    return f;
  }

  save(f: Flow): Flow {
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

  log(f: Flow, text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    f.events.push({ at: Date.now(), text, level });
    if (f.events.length > 300) {
      f.events.splice(0, f.events.length - 300);
    }
  }

  notify(f: Flow, kind: NotificationKind, title: string, body: string): void {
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
    return create(this, input);
  }

  /** Starts a flow for a story nobody started yet (New, Approved, To Do, Open...), and sets it in progress and assigned to you. */
  start(input: Parameters<FlowService['create']>[0]): Promise<Flow> {
    return start(this, input);
  }

  /**
   * Takes over a GitHub pull request opened outside Orrery: the auto-pilot handles its checks, conflicts and comments
   * until it is ready to merge, then it is merged by you (or by auto-merge). No work item is changed.
   */
  adoptPr(input: { url: string; autopilot: boolean; autoMerge: boolean; model?: string }): Promise<Flow> {
    return adoptPr(this, input);
  }

  /** Tasks of the flow's story, for adding tasks while editing. */
  storyTasks(id: string): Promise<{ id: number; title: string; state: string }[]> {
    return storyTasks(this, id);
  }

  checkTasks(tasks: FlowTask[], prMode: PrMode): void {
    return checkTasks(this, tasks, prMode);
  }

  /**
   * Changes the tasks (add, remove, reorder) and the pull request mode of a flow, also while it runs.
   * Steps that already started keep their state; steps of removed tasks are dropped unless an agent works on them.
   */
  edit(id: string, input: { tasks: FlowTask[]; prMode?: PrMode }): Promise<Flow> {
    return edit(this, id, input);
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
    return update(this, id, patch);
  }

  pause(id: string): Flow {
    return pause(this, id);
  }

  resume(id: string): Flow {
    return resume(this, id);
  }

  stop(id: string): Promise<Flow> {
    return stop(this, id);
  }

  stepAction(id: string, stepId: string, action: 'skip' | 'retry' | 'remove' | 'continue' | 'merge' | 'set-pr', value?: string): Promise<Flow> {
    return stepAction(this, id, stepId, action, value);
  }

  stopRuns(s: FlowStep): Promise<void> {
    return stopRuns(this, s);
  }

  finish(s: FlowStep, status: FlowStep['status'], detail?: string): void {
    return finish(this, s, status, detail);
  }

  // ---------- engine ----------

  kick(delayMs = 200): void {
    setTimeout(() => void this.tick(), delayMs).unref();
  }

  private tick(): Promise<void> {
    return tick(this);
  }

  /** A pull request step that needs you continues by itself once its PR was merged outside the flow, or its stuck checks are green again. */
  recheck(f: Flow): Promise<void> {
    return recheck(this, f);
  }

  /** Flows made before process tasks were recognized: their coding steps are stopped and replaced by the test or deploy step. */
  fixProcessTasks(f: Flow): Promise<boolean> {
    return fixProcessTasks(this, f);
  }

  /** A test or deploy step starting: its process task (Technical test, Deploy to stg...) is picked up, and closed when the step is done. */
  bindProcessTask(f: Flow, s: FlowStep): Promise<void> {
    return bindProcessTask(this, f, s);
  }

  advance(f: Flow): Promise<void> {
    return advance(this, f);
  }

  /**
   * Keeps the task's Azure DevOps state in step with the flow: in review once its own pull request is open,
   * closed once its work is finished (merged, reviewed when there is no merge step, or coded on the story branch).
   */
  onStepDone(f: Flow, s: FlowStep): Promise<void> {
    return onStepDone(this, f, s);
  }

  moveTask(f: Flow, taskId: number, target: 'review' | 'closed'): Promise<void> {
    return moveTask(this, f, taskId, target);
  }

  /** Picking a task up: Active (the in-progress state of its type) and assigned to you; done or resolved tasks keep their state. */
  pickUp(f: Flow, taskId: number): Promise<void> {
    return pickUp(this, f, taskId);
  }

  area(f: Flow): TrackerArea {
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

  repo(f: Flow, taskId?: number): RepoConfig {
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
  followRun(s: FlowStep, runId: string | undefined): Run | undefined {
    return followRun(this, s, runId);
  }

  prOf(f: Flow, s: FlowStep): string | undefined {
    return prOf(this, f, s);
  }

  /** Merge results of the tasks a story or process step covers (or of its own task). */
  merged(f: Flow, s: FlowStep): { repo: string; commit: string; taskId?: number }[] {
    return merged(this, f, s);
  }

  readonly handlers: Record<StepKind, (f: Flow, s: FlowStep) => Promise<void>> = handlers(this);

  testStep(f: Flow, s: FlowStep, environment: 'dev' | 'local'): Promise<void> {
    return testStep(this, f, s, environment);
  }

  /**
   * The human's call on each finding of a technical test: accepted ones are recorded on the story with the reason;
   * the others go into a fix cycle (a new task under the story, coded and merged, then dev and a re-test of those cases).
   */
  decideFindings(id: string, stepId: string, input: { decisions: FindingDecision[]; repo?: string }): Promise<Flow> {
    return decideFindings(this, id, stepId, input);
  }

  /** Where the pull request's checks or merge queue stand, with the job step or pipeline stage of running checks. */
  prLive(ref: PrRef, pr: PrState): Promise<FlowStep['progress']> {
    return prLive(this, ref, pr);
  }

  /** Components to release and the tag the flow's work produced on each, as the Deploy button finds them. */
  releaseTargets(
    f: Flow,
    s: FlowStep,
    env: 'stg' | 'prd',
    workItemId: number,
  ): Promise<{ targets: { component: string; taskTag?: string; repo?: string }[] } | { wait: string } | { attention: string }> {
    return releaseTargets(this, f, s, env, workItemId);
  }

  /** Components a merged commit ships, kept on the step so GitHub is asked once. */
  commitComponents(s: FlowStep, repo: string, commit: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
    return commitComponents(this, s, repo, commit);
  }

  deployStep(f: Flow, s: FlowStep, env: 'stg' | 'prd'): Promise<void> {
    return deployStep(this, f, s, env);
  }

  init(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.migrateProcessTasks().finally(() => this.kick());
    bus.on('event', (e: { topic: string; data: unknown }) => {
      // A run or deployment of a flow changed: move the flow without waiting for the timer.
      if (
        e.topic === 'deploy' ||
        (e.topic === 'run' &&
          (e.data as { snapshot?: { status?: string } }).snapshot?.status &&
          !ACTIVE.includes((e.data as { snapshot: { status: Run['status'] } }).snapshot.status))
      ) {
        this.kick();
      }
    });
  }

  private migrateProcessTasks(): Promise<void> {
    return migrateProcessTasks(this);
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
