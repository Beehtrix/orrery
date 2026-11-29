import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type EstimateMode, type TaskingMarker } from '../trackers/estimate.js';
import { TRACKER_MCP, normalizeArea, trackerContext, trackerFor } from '../trackers/index.js';
import { boardLabel } from '../trackers/profiles.js';
import type { FieldUpdate, TeamMember, Tracker, WorkItem, WorkItemSnapshot, WorkItemState, WorkItemViewKind } from '../trackers/types.js';
import type { AppToolHost } from '../app-api/tools.js';
import { config, paths } from '../config.js';
import { all, one, run as dbRun } from '../db.js';
import { registerBridgeHandlers } from '../engine/bridge.js';
import { engineFor, isAcpEngine } from '../engine/registry.js';
import type { EngineSession, PermissionCall, PromptImage, SessionEvent, UsageReport } from '../engine/types.js';
import { bus, notify } from '../events.js';
import { setMcpWriteGuard } from '../mcp/gateway.js';
import { issueToken, revokeRunTokens } from '../mcp/tokens.js';
import type { EnvTag } from '../mcp/types.js';
import { upstream } from '../mcp/upstream.js';
import type { Finding } from '../monitoring/types.js';
import { type TrackerArea, type RepoConfig, defaults, settings } from '../settings.js';
import { errorMessage, newId } from '../util.js';
import { internalHeaders, notifySupervisor, ownedByOther, selfOwner, supervised } from '../worker.js';
import { decide, PERMISSION_LEVELS, type PermissionLevel } from './permission.js';
import { type PromptContext, type TestEnvironment, type TestRequest } from './prompts.js';
import { deleteLive } from './live.js';
import { ACTIVE, type ChatMessage, type ImplementMode, Run, type RunKind, type RunMeta, type RunSnapshot, type RunStatus, StoppedError } from './run.js';
import { type SessionNode, type TreeRun } from './tree.js';
import { createChat, chatSend, configureChat, checkpoint, restore, fork, send } from './parts/chat.js';
import { tree, archive, describeWorkItems } from './parts/sessions.js';
import { movePrWorkItem, onPullRequestOpened, watchPullRequests } from './parts/pullRequests.js';
import { startImplement, pickUpWorkItem, startPublish } from './parts/implement.js';
import {
  startSubtask,
  storyChildren,
  storyComments,
  markersFor,
  finishTasking,
  fillProcessEstimates,
  createSubtaskRun,
  executeSubtask,
  startSprintEstimate,
} from './parts/tasking.js';
import { startTest, linkTestPage } from './parts/testing.js';
import { startAutomation, startMonitoring, startFix, startAutopilot } from './parts/background.js';

export const SPRINT_ESTIMATE_PARALLEL = 3;
export const MAX_INSTRUCTIONS = 4000;
const PR_POLL_MS = 5 * 60_000;
/** Pull requests of runs older than this are no longer watched for their merge. */
export const PR_WATCH_DAYS = 30;
/** How often the sessions tree may ask Azure DevOps about the work items of older runs. */
export const DESCRIBE_EVERY_MS = 5 * 60_000;
export const TREE_LIMIT = 2000;

/** Observes an engine session without changing it: what a model comparison records about each candidate. */
export interface SessionTap {
  onEvent?(e: SessionEvent): void;
  onPermission?(call: PermissionCall, allowed: boolean): void;
  onLog?(line: string): void;
  onUsage?(usage: UsageReport): void;
  /** The engine session started (its model and engine session id are known). */
  onStarted?(session: EngineSession): void;
}

/** An image pasted in the UI, base64 encoded. */
export type ImageInput = Omit<PromptImage, 'path'>;

export interface Row {
  id: string;
  kind: RunKind;
  title: string;
  status: RunStatus;
  meta: string;
  transcript: string;
  automation_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface AutomationSpec {
  id: string;
  name: string;
  prompt: string;
  agent?: string;
  servers: string[];
  writePolicy: 'deny' | 'ask' | 'allow';
  timeoutMinutes: number;
}

export function permissionLevel(): PermissionLevel {
  const level = settings.get<PermissionLevel>('agents.permissionLevel', 'balanced');

  return PERMISSION_LEVELS.includes(level) ? level : 'balanced';
}

export function fillTemplate(text: string, lastRunAt?: number): string {
  const now = new Date();
  const vars: Record<string, string> = {
    date: now.toISOString().slice(0, 10),
    datetime: now.toISOString(),
    yesterday: new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10),
    lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : 'never',
  };
  return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

export class RunManager {
  readonly runs = new Map<string, Run>();
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly publishTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; indexes: Set<number> }>();
  private readonly unregister = new Map<string, () => void>();
  private shuttingDown = false;
  private reportTimer?: ReturnType<typeof setTimeout>;
  private prTimer?: ReturnType<typeof setInterval>;
  describeAfter = 0;
  /** Work items Azure DevOps did not return; not asked again until a restart. */
  readonly undescribable = new Set<number>();

  /** Runs that were active when the app stopped cannot resume their engine process; runs an older dev process still drives are left alone. */
  init(): void {
    setMcpWriteGuard((runId, server, envTag, tool) => this.onMcpWrite(runId, server, envTag, tool));
    this.prTimer = setInterval(() => void this.watchPullRequests(), PR_POLL_MS);
    this.prTimer.unref();
    const rows = all<Pick<Row, 'id' | 'kind' | 'meta'>>(`SELECT id, kind, meta FROM runs WHERE status IN (${ACTIVE.map(() => '?').join(',')})`, ...ACTIVE);
    for (const row of rows) {
      if (ownedByOther((JSON.parse(row.meta) as RunMeta).owner)) {
        continue;
      }
      if (row.kind === 'chat') {
        dbRun("UPDATE runs SET status = 'idle' WHERE id = ?", row.id);
      } else {
        dbRun("UPDATE runs SET status = 'stopped', meta = json_set(coalesce(meta, '{}'), '$.interrupted', json('true')) WHERE id = ?", row.id);
      }
    }
  }

  /** True while another app process drives the run (dev hand-over after a rebuild). */
  drivenElsewhere(id: string): boolean {
    const row = one<Pick<Row, 'status' | 'meta'>>('SELECT status, meta FROM runs WHERE id = ?', id);
    return !!row && ACTIVE.includes(row.status) && ownedByOther((JSON.parse(row.meta) as RunMeta).owner);
  }

  /** Tells scripts/dev-server.mjs which runs this process drives, so it keeps it alive and routes their requests here. */
  reportActive(now = false): void {
    if (!supervised || (this.reportTimer && !now)) {
      return;
    }
    clearTimeout(this.reportTimer);
    const send = (): void => {
      this.reportTimer = undefined;
      const active = [...this.runs.values()].filter((r) => ACTIVE.includes(r.status) && !ownedByOther(r.meta.owner)).map((r) => r.id);
      notifySupervisor({ type: 'runs', active });
    };
    if (now) {
      send();
    } else {
      this.reportTimer = setTimeout(send, 200);
    }
  }

  list(limit = 100, kind?: string): RunSnapshot[] {
    const rows = kind
      ? all<Row>('SELECT * FROM runs WHERE kind = ? ORDER BY updated_at DESC LIMIT ?', kind, limit)
      : all<Row>('SELECT * FROM runs ORDER BY updated_at DESC LIMIT ?', limit);
    return rows.map((r) => this.runs.get(r.id)?.snapshot() ?? this.fromRow(r).snapshot());
  }

  get(id: string): Run | undefined {
    const live = this.runs.get(id);
    if (live) {
      return live;
    }
    const row = one<Row>('SELECT * FROM runs WHERE id = ?', id);
    if (!row) {
      return undefined;
    }
    const run = this.fromRow(row);
    // Another process drives it: hand out a fresh copy each time instead of caching a stale one.
    if (ACTIVE.includes(run.status) && ownedByOther(run.meta.owner)) {
      return run;
    }
    this.track(run);
    return run;
  }

  transcript(id: string): ChatMessage[] {
    return this.get(id)?.transcript ?? [];
  }

  async delete(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (run?.busy) {
      await run.stop();
    }
    this.runs.delete(id);
    dbRun('DELETE FROM runs WHERE id = ?', id);
    deleteLive(id);
    bus.publish('run', { id, deleted: true });
  }

  /** Runs grouped for the sessions panel; fills in the work items of older runs in the background. */
  tree(includeArchived = false): SessionNode[] {
    return tree(this, includeArchived);
  }

  /** Archived runs leave the sessions tree until archived runs are shown; active runs are skipped. Returns how many changed. */
  archive(ids: string[], archived: boolean): number {
    return archive(this, ids, archived);
  }

  /** Older runs only know their work item id: reads title, type and story from Azure DevOps so the tree can group them. */
  describeWorkItems(list: TreeRun[]): Promise<void> {
    return describeWorkItems(this, list);
  }

  patchMeta(id: string, patch: Partial<RunMeta>): void {
    const live = this.runs.get(id);
    if (live) {
      Object.assign(live.meta, patch);
      this.save(live);
    } else {
      dbRun('UPDATE runs SET meta = json_patch(meta, ?) WHERE id = ?', JSON.stringify(patch), id);
    }
  }

  private fromRow(row: Row): Run {
    const run = new Run(row.id, row.kind, row.title, row.status, JSON.parse(row.meta) as RunMeta);
    run.transcript = JSON.parse(row.transcript) as ChatMessage[];
    run.createdAt = row.created_at;
    run.updatedAt = row.updated_at;
    return run;
  }

  create(kind: RunKind, title: string, meta: Omit<RunMeta, 'cwd'> & { cwd?: string }): Run {
    const id = newId();
    const cwd = meta.cwd ?? path.join(paths.workspace, 'runs', id);
    mkdirSync(cwd, { recursive: true });
    const run = new Run(id, kind, title, 'queued', { ...meta, cwd, startedAt: Date.now(), owner: selfOwner(config.port) });
    dbRun(
      'INSERT INTO runs(id, kind, title, status, meta, transcript, automation_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      kind,
      title,
      run.status,
      JSON.stringify(run.meta),
      '[]',
      meta.automationId ?? null,
      run.createdAt,
      run.updatedAt,
    );
    this.track(run);
    bus.publish('run', { snapshot: run.snapshot(), messages: [] });
    return run;
  }

  private track(run: Run): void {
    this.runs.set(run.id, run);
    let lastStatus = run.status;
    run.onChange = (r, indexes) => {
      if (r.status === 'needsInput' && lastStatus !== 'needsInput' && !r.meta.auto) {
        notify({
          kind: 'agentInput',
          title: r.title,
          body: r.permission ? `Permission: ${r.permission.text}` : (r.question ?? 'The agent is waiting for your reply.'),
          link: r.kind === 'chat' ? `/investigate/${r.id}` : `/runs/${r.id}`,
          tag: `run-${r.id}`,
        });
      }
      lastStatus = r.status;
      this.scheduleSave(r);
      this.schedulePublish(r, indexes);
      this.reportActive();
    };
  }

  private scheduleSave(run: Run): void {
    if (this.saveTimers.has(run.id)) {
      return;
    }
    this.saveTimers.set(
      run.id,
      setTimeout(() => {
        this.saveTimers.delete(run.id);
        this.save(run);
      }, 700),
    );
  }

  save(run: Run): void {
    dbRun(
      'UPDATE runs SET title = ?, status = ?, meta = ?, transcript = ?, updated_at = ? WHERE id = ?',
      run.title,
      run.status,
      JSON.stringify(run.meta),
      JSON.stringify(run.transcript),
      run.updatedAt,
      run.id,
    );
  }

  private schedulePublish(run: Run, indexes: number[]): void {
    const pending = this.publishTimers.get(run.id);
    if (pending) {
      indexes.forEach((i) => pending.indexes.add(i));
      return;
    }
    const entry = {
      indexes: new Set(indexes),
      timer: setTimeout(() => {
        this.publishTimers.delete(run.id);
        const messages = [...entry.indexes].filter((i) => run.transcript[i]).map((i) => ({ i, m: run.transcript[i] }));
        bus.publish('run', { snapshot: run.snapshot(), messages });
      }, 120),
    };
    this.publishTimers.set(run.id, entry);
  }

  /** Enabled servers, optionally narrowed to an environment (servers without a tag always apply). */
  defaultServers(environment?: string): string[] {
    return upstream
      .statusList()
      .filter((s) => s.enabled && (!environment || s.envTag === 'none' || s.envTag === environment))
      .map((s) => s.name);
  }

  /** The work tracker's MCP server is shown to agents as `tracker`, whatever its name. */
  aliases(): Record<string, string> {
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
    const active = areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
    const catalogIds = active ? TRACKER_MCP[active.provider] : [];
    const server =
      settings.get<string | null>('tracker.server', null) ??
      upstream.names().find((n) => upstream.config(n)?.enabled && catalogIds.includes(upstream.config(n)?.catalogId ?? ''));
    return server ? { [server]: 'tracker' } : {};
  }

  async openSession(
    run: Run,
    opts: {
      agent?: string;
      readOnly?: boolean;
      instructions?: string;
      tap?: SessionTap;
      env?: Record<string, string | undefined>;
      askPermission?: boolean;
    } = {},
  ): Promise<EngineSession> {
    const app = run.kind === 'chat' ? this.appHost(run) : undefined;
    if (!this.unregister.has(run.id)) {
      this.unregister.set(
        run.id,
        registerBridgeHandlers(run.id, {
          askHuman: (q) => run.noteQuestion(q),
          submitReview: (r) => {
            run.review = r;
          },
          reportStatus: (s) => run.noteStatus(s),
          reportProgress: (p) => run.noteProgress(p.summary, p.done, p.total),
          submitReport:
            run.kind === 'monitoring'
              ? (r) => {
                  run.report = r;
                  run.push('system', 'Monitoring report submitted.');
                }
              : undefined,
          app,
        }),
      );
    }
    const engine = engineFor(run.meta.engine);
    const session = engine.createSession({
      runId: run.id,
      cwd: run.meta.cwd,
      agent: opts.agent,
      model: run.meta.model,
      effort: run.meta.effort,
      servers: run.meta.servers.filter((s) => upstream.config(s)?.enabled),
      aliases: run.meta.aliases,
      token: issueToken({ runId: run.id, servers: run.meta.servers }),
      instructions: opts.instructions,
      bridge: {
        askHuman: (q) => run.noteQuestion(q),
        submitReview: (r) => {
          run.review = r;
        },
        reportStatus: (s) => run.noteStatus(s),
        reportProgress: (p) => run.noteProgress(p.summary, p.done, p.total),
        app,
      },
      onEvent: (e) => {
        opts.tap?.onEvent?.(e);
        run.onSessionEvent(e);
      },
      onPermission: async (call) => {
        const allowed = await this.onPermission(run, call, opts.readOnly ?? false);
        opts.tap?.onPermission?.(call, allowed);
        return allowed;
      },
      onLog: (line) => {
        opts.tap?.onLog?.(line);
        if (/error|fail|denied|unauthori/i.test(line)) {
          console.warn(`[run ${run.id}] ${line}`);
        }
      },
      onUsage: opts.tap?.onUsage,
      env: opts.env,
      askPermission: opts.askPermission,
    });
    run.sessions.add(session);
    await session.start();
    opts.tap?.onStarted?.(session);
    // Shown in the message box: what the engine runs with when no choice was made.
    if ((session.model && !run.meta.model) || (session.effort && !run.meta.effort)) {
      run.meta.model ??= session.model;
      run.meta.effort ??= session.effort;
      run.emit();
    }
    return session;
  }

  private async onPermission(run: Run, call: PermissionCall, readOnly: boolean): Promise<boolean> {
    const pushes = run.kind === 'implement' || run.kind === 'autopilot' || run.kind === 'publish';
    const { decision, reason } = decide(
      {
        workdir: run.meta.cwd,
        branch: pushes ? run.meta.branch : undefined,
        readOnly,
        noPush: !pushes && run.kind !== 'chat',
        level: permissionLevel(),
        scratch: [...new Set(['/tmp', os.tmpdir()])],
      },
      call,
    );
    if (decision === 'allow') {
      return true;
    }
    if (decision === 'deny') {
      run.push('system', `Denied: ${call.title ?? call.kind} (${reason})`);
      return false;
    }
    return this.ask(run, `Allow "${call.title ?? call.kind}"? (${reason})`, call.title ?? call.kind ?? 'tool', reason);
  }

  /** The app's own features for a chat: changes need the same approval as a critical command. */
  private appHost(run: Run): AppToolHost {
    return {
      confirm: async (a) => {
        const title = `${a.method} ${a.path}`;
        if (permissionLevel() === 'autonomous') {
          run.push('system', `${a.destructive ? 'Denied' : 'Allowed'} in autonomous mode: app action ${title}`);
          return !a.destructive;
        }
        return this.ask(run, `Allow the app action "${title}"? (${a.summary})`, title, a.summary);
      },
      open: (path) => bus.publish('chat.navigate', { runId: run.id, path }),
    };
  }

  private async ask(run: Run, text: string, title: string, reason: string): Promise<boolean> {
    if (run.meta.writePolicy === 'deny' || run.meta.writePolicy === 'allow') {
      const allow = run.meta.writePolicy === 'allow';
      run.push('system', `${allow ? 'Allowed' : 'Denied'} by automation policy: ${title} (${reason})`);
      return allow;
    }
    return run.askPermission(text);
  }

  /** MCP calls that change data on a shared environment need the same approval as a critical command. */
  private async onMcpWrite(runId: string, server: string, envTag: EnvTag, tool: string): Promise<string | undefined> {
    const run = this.runs.get(runId);
    const level = permissionLevel();
    const shared = envTag === 'stg' || envTag === 'prd' || (level === 'strict' && envTag === 'dev');
    if (!run || !shared || level === 'autonomous') {
      return undefined;
    }
    const reason = `changes data on ${envTag}`;
    const allowed = await this.ask(run, `Allow MCP tool "${server}/${tool}"? (${reason})`, `${server}/${tool}`, reason);

    return allowed ? undefined : `The call to "${tool}" was denied: it ${reason} and was not approved.`;
  }

  /** Wraps a job: status handling, errors, cleanup of sessions and tokens. */
  async execute(run: Run, job: () => Promise<void>, onEnd?: () => Promise<void>): Promise<void> {
    run.stopped = false;
    run.meta.error = undefined;
    run.meta.owner = selfOwner(config.port);
    try {
      await job();
      if (!run.stopped && run.kind !== 'chat') {
        run.setStatus('done');
      }
    } catch (e) {
      if (this.shuttingDown) {
        // The app stops: the run can be restarted, it did not fail.
        run.meta.interrupted = true;
        run.setStatus('stopped');
      } else if (e instanceof StoppedError || run.stopped) {
        run.setStatus('stopped');
      } else {
        run.meta.error = errorMessage(e);
        run.push('system', `Failed: ${run.meta.error}`);
        run.setStatus(run.kind === 'chat' ? 'idle' : 'failed');
      }
    } finally {
      if (run.kind !== 'chat' || run.stopped) {
        this.release(run);
      }
      this.save(run);
      await onEnd?.().catch((e) => console.warn(`[run ${run.id}] ${errorMessage(e)}`));
    }
  }

  /** Ends the run's engine sessions and revokes their tokens. */
  release(run: Run): void {
    for (const s of run.sessions) {
      s.dispose();
    }
    run.sessions.clear();
    run.chatSession = undefined;
    revokeRunTokens(run.id);
    this.unregister.get(run.id)?.();
    this.unregister.delete(run.id);
  }

  withPreamble(run: Run, instructions: string | undefined, text: string): string {
    return isAcpEngine(run.meta.engine) && instructions ? `${instructions}\n\n---\n\n${text}` : text;
  }

  // ---------- Investigate chat ----------

  createChat(input: { message: string; images?: ImageInput[]; servers?: string[]; environment?: string; model?: string; effort?: string }): Run {
    return createChat(this, input);
  }

  chatSend(run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    return chatSend(this, run, text, rawImages);
  }

  /** Changes the model, effort, MCP servers or environment of a chat; they apply from the next message. */
  configureChat(run: Run, change: Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>>): void {
    return configureChat(this, run, change);
  }

  /** Checkpoints sit before each user message of a chat; returns the position of the one sent at `ts`. */
  checkpoint(run: Run, ts: number): number {
    return checkpoint(this, run, ts);
  }

  /** Back to before the user message sent at `ts`: the rest goes, and the next message starts a new engine session with the remaining history. */
  restore(run: Run, ts: number): void {
    return restore(this, run, ts);
  }

  /** A new chat with the conversation before the user message sent at `ts`; the sessions tree shows it under this one. */
  fork(parent: Run, ts: number): Run {
    return fork(this, parent, ts);
  }

  // ---------- Work items ----------

  /** Agent and status of the runs that can be continued after they finished. */
  static readonly CONTINUE: Partial<Record<RunKind, { agent?: string; readOnly?: boolean; status: RunStatus; converse?: boolean }>> = {
    test: { agent: 'technical-tester', status: 'testing' },
    subtask: { agent: 'subtasker', readOnly: true, status: 'subtasking', converse: true },
    implement: { status: 'coding' },
    fix: { status: 'coding' },
    autopilot: { status: 'fixing' },
  };

  /** A message for a run: answers a waiting agent, or wakes a finished run in a new session that gets the transcript as context. */
  send(run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    return send(this, run, text, rawImages);
  }

  // ---------- Work items ----------

  areaNamed(name?: string): TrackerArea {
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
    const chosen = areas.find((a) => a.name === name) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
    if (!chosen) {
      throw new Error('No work tracking board configured. Add one in Settings > Work tracking.');
    }
    return chosen;
  }

  tracker(area: TrackerArea): Tracker {
    return trackerFor(area);
  }

  async loadWorkItems(area: TrackerArea, view?: WorkItemViewKind, iterationId?: string): Promise<WorkItemSnapshot> {
    const loaded = await this.tracker(area).load(view, iterationId);
    return { ...loaded, board: { name: area.name, provider: area.provider, label: boardLabel(normalizeArea(area)) } };
  }

  async workItemStates(area: TrackerArea, type: string): Promise<WorkItemState[]> {
    return this.tracker(area).states(type);
  }

  async workItem(area: TrackerArea, id: number): Promise<WorkItem | undefined> {
    return this.tracker(area).item(id);
  }

  async workItemChildren(area: TrackerArea, id: number): Promise<WorkItem[]> {
    return this.tracker(area).children(id);
  }

  workItemBatch(area: TrackerArea, ids: number[]): Promise<WorkItem[]> {
    return this.tracker(area).items(ids);
  }

  async updateWorkItem(area: TrackerArea, id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    return this.tracker(area).update(id, fields);
  }

  /** Creates a Task under the parent, in the parent's area and iteration. */
  async createChildTask(area: TrackerArea, parent: WorkItem, title: string, descriptionHtml?: string, extra: FieldUpdate = {}): Promise<number> {
    return this.tracker(area).createChild(parent, 'Task', { ...extra, title, ...(descriptionHtml ? { description: descriptionHtml } : {}) });
  }

  async addWorkItemComment(area: TrackerArea, id: number, html: string): Promise<void> {
    await this.tracker(area).addComment(id, html);
  }

  /** Team members for assignment, and who you are; empty when the tracker cannot list them (the UI falls back to known assignees). */
  async teamMembers(area: TrackerArea): Promise<{ members: TeamMember[]; me?: TeamMember }> {
    const tracker = this.tracker(area);
    try {
      const [members, me] = await Promise.all([tracker.teamMembers(), tracker.me().catch(() => undefined)]);
      return { members, me };
    } catch (e) {
      console.warn(`Team members unavailable: ${errorMessage(e)}`);
      return { members: [] };
    }
  }

  /** Moves the run's work item in step with its pull request; returns the new state, or '' when it stays. */
  movePrWorkItem(run: Run, target: 'review' | 'closed'): Promise<string> {
    return movePrWorkItem(this, run, target);
  }

  onPullRequestOpened(run: Run): Promise<void> {
    return onPullRequestOpened(this, run);
  }

  /** Closes the work item of finished implement runs once their GitHub pull request is merged; publish runs leave the story open. */
  private watchPullRequests(): Promise<void> {
    return watchPullRequests(this);
  }

  activeFor(workItemId: number, kind: RunKind): Run | undefined {
    return [...this.runs.values()].find((r) => r.kind === kind && r.meta.workItemId === workItemId && ACTIVE.includes(r.status));
  }

  promptContext(area: TrackerArea, wi: WorkItem, branch = '', baseBranch = ''): PromptContext {
    return { workItem: wi, branch, baseBranch, trackerContext: trackerContext(area), stateAfterPullRequest: area.stateAfterPullRequest || 'Resolved' };
  }

  /**
   * `shared`: the task is coded on the branch of that story (one pull request for the story later);
   * its commits are pushed without opening a pull request.
   */
  startImplement(
    area: TrackerArea,
    workItemId: number,
    repo: RepoConfig,
    mode: ImplementMode = 'container',
    model?: string,
    shared?: { storyId: number },
  ): Promise<Run> {
    return startImplement(this, area, workItemId, repo, mode, model, shared);
  }

  /** Sets the work item to Active and assigns it to you in Azure DevOps; never blocks the run. */
  pickUpWorkItem(run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    return pickUpWorkItem(this, run, area, wi);
  }

  /** Opens the single pull request of a story whose tasks were coded on its shared branch. */
  startPublish(area: TrackerArea, storyId: number, taskIds: number[], repo: RepoConfig, model?: string): Promise<Run> {
    return startPublish(this, area, storyId, taskIds, repo, model);
  }

  startSubtask(area: TrackerArea, workItemId: number, auto = false, instructions?: string): Promise<Run> {
    return startSubtask(this, area, workItemId, auto, instructions);
  }

  storyChildren(area: TrackerArea, id: number): Promise<WorkItem[]> {
    return storyChildren(this, area, id);
  }

  storyComments(area: TrackerArea, id: number): Promise<string[]> {
    return storyComments(this, area, id);
  }

  /** Marker comments of the given stories, a few at a time, and the stories whose comments could not be read. */
  markersFor(area: TrackerArea, stories: WorkItem[]): Promise<{ markers: Map<number, TaskingMarker>; unreadable: Set<number> }> {
    return markersFor(this, area, stories);
  }

  /** Once the tasking agent created (or reshaped) tasks: posts the marker comment, then removes the Tasking task after a real tasking. */
  finishTasking(run: Run, area: TrackerArea, id: number): Promise<void> {
    return finishTasking(this, run, area, id);
  }

  /** Process tasks (Deploy, tests, Done...) keep only Remaining hours from the template; copy them into Original Estimate. Never blocks tasking. */
  fillProcessEstimates(area: TrackerArea, load: () => Promise<WorkItem[]>): Promise<number> {
    return fillProcessEstimates(this, area, load);
  }

  createSubtaskRun(
    area: TrackerArea,
    wi: WorkItem,
    auto: boolean,
    mode: EstimateMode = 'implementation',
    children: WorkItem[] = [],
    placeholderId?: number,
  ): Run {
    return createSubtaskRun(this, area, wi, auto, mode, children, placeholderId);
  }

  executeSubtask(run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    return executeSubtask(this, run, area, wi);
  }

  /** Queues one unattended tasking run per sprint item that needs tasks (full tasking, placeholder or Implementation task); a few run at a time. */
  startSprintEstimate(area: TrackerArea, iterationId?: string): Promise<{ started: number; filled: number; skipped: { id: number; reason: string }[] }> {
    return startSprintEstimate(this, area, iterationId);
  }

  startTest(area: TrackerArea, workItemId: number, environment: TestEnvironment, repo?: RepoConfig, retest?: TestRequest['retest']): Promise<Run> {
    return startTest(this, area, workItemId, environment, repo, retest);
  }

  /**
   * Adds the reported Confluence page as a Hyperlink on the Technical test (or FA test) task, else on the tested task,
   * and a comment with the link, since Hyperlinks only show in the Links tab.
   */
  linkTestPage(run: Run): Promise<void> {
    return linkTestPage(this, run);
  }

  // ---------- Automations ----------

  startAutomation(spec: AutomationSpec, lastRunAt?: number, onEnd?: (run: Run) => Promise<void>): Run {
    return startAutomation(this, spec, lastRunAt, onEnd);
  }

  async stop(id: string): Promise<void> {
    const run = this.get(id);
    const owner = run?.meta.owner;
    if (run && !this.runs.has(id) && owner && ownedByOther(owner)) {
      const res = await fetch(`http://127.0.0.1:${owner.port}/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', headers: internalHeaders() });
      if (!res.ok) {
        throw new Error(`The process driving run ${id} did not stop it (HTTP ${res.status}).`);
      }
      return;
    }
    await run?.stop();
  }

  // ---------- Monitoring ----------

  startMonitoring(
    input: { reportId: string; title: string; prompt: string; servers: string[]; timeoutMinutes: number },
    onEnd: (run: Run) => Promise<void>,
  ): Run {
    return startMonitoring(this, input, onEnd);
  }

  /** Delegates a monitoring finding to Copilot: worktree, fix with tests, review, pull request. */
  startFix(input: { reportId: string; finding: Finding; repo: RepoConfig }, onEnd: (run: Run) => Promise<void>): Promise<Run> {
    return startFix(this, input, onEnd);
  }

  /** Auto-pilot: brings a pull request branch up to date with its base, fixes conflicts, failing checks and review comments, pushes, and replies to each comment. */
  startAutopilot(
    input: { workItemId?: number; areaName?: string; repo: RepoConfig; branch: string; prUrl: string; prompt: string; model?: string },
    onEnd: (run: Run) => Promise<void>,
  ): Promise<Run> {
    return startAutopilot(this, input, onEnd);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.prTimer);
    for (const run of this.runs.values()) {
      if (ACTIVE.includes(run.status) && run.kind !== 'chat') {
        run.meta.interrupted = true;
      }
      for (const s of run.sessions) {
        s.dispose();
      }
      this.save(run);
    }
  }
}

export const runs = new RunManager();
