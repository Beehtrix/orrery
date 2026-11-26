import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickUpFields, progressFields } from '../trackers/assignment.js';
import {
  type EstimateMode,
  type TaskingMarker,
  PLACEHOLDER_MARKER,
  TASKED_MARKER,
  devTasks,
  estimateCandidates,
  estimateMode,
  isUserStory,
  markerComment,
  placeholderTask,
  processEstimatesToFill,
  selectForEstimate,
  taskingMarker,
} from '../trackers/estimate.js';
import { isOpenState, refOf, branchRef } from '../trackers/common.js';
import { TRACKER_MCP, normalizeArea, trackerContext, trackerFor } from '../trackers/index.js';
import type { FieldUpdate, TeamMember, Tracker, WorkItem, WorkItemSnapshot, WorkItemState, WorkItemViewKind } from '../trackers/types.js';
import type { AppToolHost } from '../app-api/tools.js';
import { config, paths } from '../config.js';
import { all, one, run as dbRun } from '../db.js';
import { registerBridgeHandlers } from '../engine/bridge.js';
import { codingAgent, engineFor, isAcpEngine } from '../engine/registry.js';
import type { EngineId, EngineSession, PermissionCall, PromptImage, ReviewResult } from '../engine/types.js';
import { bus, notify } from '../events.js';
import { prLabels } from '../flows/github.js';
import { ensureBranchCheckout, ensureHostCheckout, ensureHostTestCheckout, ensureRepo, ensureTestCheckout, firstRemoteBranch, repoPath, toHostPath, vscodeContainerUrl, vscodeUrlFor } from '../git.js';
import { setMcpWriteGuard } from '../mcp/gateway.js';
import { issueToken, revokeRunTokens } from '../mcp/tokens.js';
import type { EnvTag } from '../mcp/types.js';
import { upstream } from '../mcp/upstream.js';
import { fixCoderPrompt, fixPublisherPrompt, fixReviewerPrompt } from '../monitoring/prompt.js';
import { testPortalsFor } from '../portals.js';
import type { Finding } from '../monitoring/types.js';
import { type TrackerArea, type EngineSettings, type RepoConfig, defaults, settings } from '../settings.js';
import { errorMessage, newId } from '../util.js';
import { internalHeaders, notifySupervisor, ownedByOther, selfOwner, supervised } from '../worker.js';
import { decide, PERMISSION_LEVELS, type PermissionLevel } from './permission.js';
import {
  type PromptContext,
  type TestEnvironment,
  type TestRequest,
  TEST_ENVIRONMENTS,
  automationInstructions,
  chatInstructions,
  coderPrompt,
  environmentRule,
  estimatorPrompt,
  fixerPrompt,
  handoffPrompt,
  portalSection,
  publisherPrompt,
  pushPrompt,
  storyPublisherPrompt,
  reviewerPrompt,
  subtaskerPrompt,
  taskerPrompt,
  type TaskingMode,
  testerPrompt,
  writeHandoffPrompt,
} from './prompts.js';
import { copyRunImages, deleteLive, saveRunImage } from './live.js';
import { escapeHtml, testPageComment } from './testPage.js';
import { ACTIVE, type ChatMessage, type ImplementMode, Run, type RunKind, type RunMeta, type RunSnapshot, type RunStatus, StoppedError } from './run.js';
import { type SessionNode, type TreeFlow, type TreeRun, buildTree, needsDescription, nestsUnderParent, workItemMeta } from './tree.js';

const SPRINT_ESTIMATE_PARALLEL = 3;
const MAX_INSTRUCTIONS = 4000;
const PR_POLL_MS = 5 * 60_000;
/** Pull requests of runs older than this are no longer watched for their merge. */
const PR_WATCH_DAYS = 30;
/** How often the sessions tree may ask Azure DevOps about the work items of older runs. */
const DESCRIBE_EVERY_MS = 5 * 60_000;
const TREE_LIMIT = 2000;

/** An image pasted in the UI, base64 encoded. */
export type ImageInput = Omit<PromptImage, 'path'>;

interface Row {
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
  engine?: EngineId;
  servers: string[];
  writePolicy: 'deny' | 'ask' | 'allow';
  timeoutMinutes: number;
  webhookUrl?: string;
}

export function permissionLevel(): PermissionLevel {
  const level = settings.get<PermissionLevel>('agents.permissionLevel', 'balanced');

  return PERMISSION_LEVELS.includes(level) ? level : 'balanced';
}

function fillTemplate(text: string, lastRunAt?: number): string {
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
  private readonly runs = new Map<string, Run>();
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly publishTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; indexes: Set<number> }>();
  private readonly unregister = new Map<string, () => void>();
  private shuttingDown = false;
  private reportTimer?: ReturnType<typeof setTimeout>;
  private prTimer?: ReturnType<typeof setInterval>;
  private describeAfter = 0;
  /** Work items Azure DevOps did not return; not asked again until a restart. */
  private readonly undescribable = new Set<number>();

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
    // Chats from before lastUserAt was recorded: their last user message is read from the transcript.
    const rows = all<Pick<Row, 'id' | 'kind' | 'title' | 'status' | 'meta' | 'created_at' | 'updated_at'> & { last_user_at: number | null }>(
      `SELECT id, kind, title, status, meta, created_at, updated_at,
         CASE WHEN kind = 'chat' AND json_extract(meta, '$.lastUserAt') IS NULL
           THEN (SELECT max(json_extract(value, '$.ts')) FROM json_each(transcript) WHERE json_extract(value, '$.role') = 'user') END AS last_user_at
       FROM runs${includeArchived ? '' : " WHERE coalesce(json_extract(meta, '$.archived'), 0) = 0"} ORDER BY updated_at DESC LIMIT ?`,
      TREE_LIMIT,
    );
    const list: TreeRun[] = rows.map((r) => {
      const live = this.runs.get(r.id);
      const run = live
        ? { id: live.id, kind: live.kind, title: live.title, status: live.status, updatedAt: live.updatedAt, meta: live.meta }
        : { id: r.id, kind: r.kind, title: r.title, status: r.status, updatedAt: r.updated_at, meta: JSON.parse(r.meta) as RunMeta };
      return { ...run, touchedAt: run.meta.lastUserAt ?? r.last_user_at ?? r.created_at };
    });
    const flows = all<{ id: string; status: string; story: string | null; tasks: string | null }>(
      "SELECT id, status, json_extract(data, '$.story') AS story, json_extract(data, '$.tasks') AS tasks FROM flows ORDER BY created_at DESC",
    ).flatMap((f): TreeFlow[] => (f.story ? [{ id: f.id, status: f.status, story: JSON.parse(f.story), tasks: f.tasks ? JSON.parse(f.tasks) : [] }] : []));
    const automations: Record<string, string> = { dependabot: 'Dependabot' };
    for (const a of all<{ id: string; name: string | null }>("SELECT id, json_extract(config, '$.name') AS name FROM automations")) {
      automations[a.id] = a.name ?? a.id;
    }
    void this.describeWorkItems(list.filter((r) => needsDescription(r.meta) && !this.undescribable.has(r.meta.workItemId!)));
    return buildTree(list, { flows, automations });
  }

  /** Archived runs leave the sessions tree until archived runs are shown; active runs are skipped. Returns how many changed. */
  archive(ids: string[], archived: boolean): number {
    let changed = 0;
    for (const id of ids) {
      const run = this.get(id);
      if (!run || ACTIVE.includes(run.status) || !!run.meta.archived === archived) {
        continue;
      }
      run.meta.archived = archived || undefined;
      this.save(run);
      bus.publish('run', { snapshot: run.snapshot(), messages: [] });
      changed++;
    }
    return changed;
  }

  /** Older runs only know their work item id: reads title, type and story from Azure DevOps so the tree can group them. */
  private async describeWorkItems(list: TreeRun[]): Promise<void> {
    if (!list.length || Date.now() < this.describeAfter) {
      return;
    }
    this.describeAfter = Date.now() + DESCRIBE_EVERY_MS;
    const byArea = new Map<string, TreeRun[]>();
    for (const r of list) {
      const key = r.meta.areaName ?? '';
      byArea.set(key, [...(byArea.get(key) ?? []), r]);
    }
    let changed = 0;
    for (const [areaName, group] of byArea) {
      try {
        const area = this.areaNamed(areaName || undefined);
        const found = new Map((await this.workItemBatch(area, [...new Set(group.map((r) => r.meta.workItemId!))])).map((w) => [w.id, w]));
        const parentIds = [...found.values()].filter((w) => w.parentId && nestsUnderParent(w.type) && !found.has(w.parentId)).map((w) => w.parentId!);
        if (parentIds.length) {
          (await this.workItemBatch(area, [...new Set(parentIds)])).forEach((p) => found.set(p.id, p));
        }
        for (const r of group) {
          const wi = found.get(r.meta.workItemId!);
          const patch = wi && workItemMeta(wi, wi.parentId ? found.get(wi.parentId) : undefined);
          if (!patch || needsDescription(patch)) {
            this.undescribable.add(r.meta.workItemId!);
          }
          if (patch) {
            this.patchMeta(r.id, patch);
            changed++;
          }
        }
      } catch (e) {
        console.warn(`Could not read the work items of older runs: ${errorMessage(e)}`);
      }
    }
    if (changed) {
      bus.publish('run', { described: changed });
    }
  }

  private patchMeta(id: string, patch: Partial<RunMeta>): void {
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

  private create(kind: RunKind, title: string, meta: Omit<RunMeta, 'cwd'> & { cwd?: string }): Run {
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

  private save(run: Run): void {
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

  private engineSettings(): EngineSettings {
    return settings.get<EngineSettings>('engine', defaults.engine);
  }

  /** Enabled servers, optionally narrowed to an environment (servers without a tag always apply). */
  defaultServers(environment?: string): string[] {
    return upstream
      .statusList()
      .filter((s) => s.enabled && (!environment || s.envTag === 'none' || s.envTag === environment))
      .map((s) => s.name);
  }

  /** The work tracker's MCP server is shown to agents as `tracker`, whatever its name. */
  private aliases(): Record<string, string> {
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
    const active = areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
    const catalogIds = active ? TRACKER_MCP[active.provider] : [];
    const server = settings.get<string | null>('tracker.server', null) ?? upstream.names().find((n) => upstream.config(n)?.enabled && catalogIds.includes(upstream.config(n)?.catalogId ?? ''));
    return server ? { [server]: 'tracker' } : {};
  }

  private async openSession(run: Run, opts: { agent?: string; readOnly?: boolean; instructions?: string } = {}): Promise<EngineSession> {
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
      onEvent: (e) => run.onSessionEvent(e),
      onPermission: (call) => this.onPermission(run, call, opts.readOnly ?? false),
      onLog: (line) => {
        if (/error|fail|denied|unauthori/i.test(line)) {
          console.warn(`[run ${run.id}] ${line}`);
        }
      },
    });
    run.sessions.add(session);
    await session.start();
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
  private async execute(run: Run, job: () => Promise<void>, onEnd?: () => Promise<void>): Promise<void> {
    const startedAt = Date.now();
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
  private release(run: Run): void {
    for (const s of run.sessions) {
      s.dispose();
    }
    run.sessions.clear();
    run.chatSession = undefined;
    revokeRunTokens(run.id);
    this.unregister.get(run.id)?.();
    this.unregister.delete(run.id);
  }

  private withPreamble(run: Run, instructions: string | undefined, text: string): string {
    return isAcpEngine(run.meta.engine) && instructions ? `${instructions}\n\n---\n\n${text}` : text;
  }

  // ---------- Investigate chat ----------

  createChat(input: { message: string; images?: ImageInput[]; servers?: string[]; environment?: string; engine?: EngineId; model?: string; effort?: string }): Run {
    const engine = input.engine ?? this.engineSettings().default;
    const servers = input.servers?.length ? input.servers : this.defaultServers(input.environment);
    const title = (input.message || 'Image').replace(/\s+/g, ' ').slice(0, 80);
    const run = this.create('chat', title, { engine, servers, environment: input.environment, model: input.model, effort: input.effort, aliases: this.aliases() });
    void this.chatSend(run, input.message, input.images);
    return run;
  }

  async chatSend(run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    const images = rawImages.map((i): PromptImage => ({ ...i, path: saveRunImage(run.id, i).path }));
    if (run.kind !== 'chat') {
      run.sendUserMessage(text, images);
      return;
    }
    if (run.busy) {
      run.sendUserMessage(text, images);
      return;
    }
    run.pushUser(text, images);
    run.setStatus('running');
    await this.execute(run, async () => {
      const servers = run.meta.servers
        .map((n) => upstream.config(n))
        .filter((c) => c?.enabled)
        .map((c) => ({ name: run.meta.aliases?.[c!.name] ?? c!.name, envTag: c!.envTag, readOnly: c!.readOnly, title: c!.title, catalogId: c!.catalogId }));
      const instructions = chatInstructions(servers, run.meta.environment);
      let prompt = text;
      if (run.chatSession && run.pendingSettings) {
        const live =
          run.pendingSettings === 'model' &&
          (await run.chatSession.configure?.({ model: run.meta.model, effort: run.meta.effort }).catch((e) => {
            console.warn(`[run ${run.id}] Could not switch the model in the session: ${errorMessage(e)}`);
            return false;
          }));
        if (!live) {
          this.release(run);
        }
      }
      run.pendingSettings = undefined;
      if (!run.chatSession) {
        const history = run.transcript.length > 1 ? run.historyText() : '';
        run.chatSession = await this.openSession(run, { instructions });
        const withHistory = history ? `Conversation so far (for context):\n${history}\n\nNew message:\n${text}` : text;
        prompt = this.withPreamble(run, instructions, withHistory);
      }
      await run.turn(run.chatSession, prompt, false, images);
      if (!run.stopped) {
        run.setStatus('idle');
      }
    });
  }

  /** Changes the model, effort, MCP servers or environment of a chat; they apply from the next message. */
  configureChat(run: Run, change: Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>>): void {
    if (run.kind !== 'chat') {
      throw new Error('Only chats can change these settings');
    }
    const m = run.meta;
    const differs = (k: keyof typeof change): boolean => k in change && JSON.stringify(change[k]) !== JSON.stringify(m[k]);
    // A session gets its MCP servers and instructions when it starts.
    if (differs('servers') || differs('environment')) {
      run.pendingSettings = 'restart';
    } else if ((differs('model') || differs('effort')) && run.pendingSettings !== 'restart') {
      run.pendingSettings = 'model';
    }
    Object.assign(m, change);
    this.save(run);
    run.emit();
  }

  /** Checkpoints sit before each user message of a chat; returns the position of the one sent at `ts`. */
  private checkpoint(run: Run, ts: number): number {
    if (run.kind !== 'chat') {
      throw new Error('Only chats have checkpoints');
    }
    const at = run.transcript.findIndex((m) => m.role === 'user' && m.ts === ts);
    if (at < 0) {
      throw new Error('That message is no longer in the chat');
    }
    return at;
  }

  /** Back to before the user message sent at `ts`: the rest goes, and the next message starts a new engine session with the remaining history. */
  restore(run: Run, ts: number): void {
    const at = this.checkpoint(run, ts);
    if (ACTIVE.includes(run.status)) {
      throw new Error('Stop the chat before restoring a checkpoint');
    }
    this.release(run);
    run.truncate(at);
    this.save(run);
    bus.publish('run', { snapshot: run.snapshot(), reset: true });
  }

  /** A new chat with the conversation before the user message sent at `ts`; the sessions tree shows it under this one. */
  fork(parent: Run, ts: number): Run {
    const at = this.checkpoint(parent, ts);
    const m = parent.meta;
    const title = `${parent.title.replace(/ \(fork\)$/, '').slice(0, 73)} (fork)`;
    const run = this.create('chat', title, { engine: m.engine, servers: m.servers, aliases: m.aliases, environment: m.environment, model: m.model, effort: m.effort, forkOf: parent.id });
    run.transcript = parent.transcript.slice(0, at).map((msg) => ({ ...msg }));
    copyRunImages(
      parent.id,
      run.id,
      run.transcript.flatMap((msg) => msg.images ?? []),
    );
    run.setStatus('idle');
    this.save(run);
    return run;
  }

  // ---------- Work items ----------

  /** Agent and status of the runs that can be continued after they finished. */
  private static readonly CONTINUE: Partial<Record<RunKind, { agent?: string; readOnly?: boolean; status: RunStatus; converse?: boolean }>> = {
    test: { agent: 'technical-tester', status: 'testing' },
    subtask: { agent: 'subtasker', readOnly: true, status: 'subtasking', converse: true },
    implement: { status: 'coding' },
    fix: { status: 'coding' },
    autopilot: { status: 'fixing' },
  };

  /** A message for a run: answers a waiting agent, or wakes a finished run in a new session that gets the transcript as context. */
  async send(run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    const how = RunManager.CONTINUE[run.kind];
    // Continuing an archived run brings it back to the tree.
    run.meta.archived = undefined;
    if (run.kind === 'chat') {
      return this.chatSend(run, text, rawImages);
    }
    const images = rawImages.map((i): PromptImage => ({ ...i, path: saveRunImage(run.id, i).path }));
    if (run.busy || !how) {
      run.sendUserMessage(text, images);
      return;
    }
    run.pushUser(text, images);
    run.setStatus(how.status);
    const tasking = run.kind === 'subtask' && !!run.meta.tasking;
    await this.execute(run, async () => {
      const m = run.meta;
      const history = run.historyText();
      const result = [m.outcome && `outcome ${m.outcome}`, m.summary].filter(Boolean).join(': ');
      const session = await this.openSession(run, { agent: tasking ? 'tasker' : how.agent, readOnly: how.readOnly });
      // Portals saved after the run started must reach the new session too.
      const portals = run.kind === 'test' && m.environment ? testPortalsFor(m.environment as TestEnvironment) : [];
      await run.turn(
        session,
        [
          `You are continuing a ${run.kind} session that already ended${m.workItemId ? ` for #${m.workItemId}` : ''}${m.branch ? ` on branch ${m.branch}` : ''}. Your working directory is the same as before: ${m.cwd}.`,
          run.kind === 'test' && m.environment ? environmentRule(m.environment as TestEnvironment) : '',
          result ? `Result so far: ${result}` : '',
          history ? `Conversation so far:\n${history}` : '',
          portals.length ? portalSection(portals).join('\n').trim() : '',
          `New message from the user (do what it asks; call report_status again only if the result changes):\n${text}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        how.converse,
        images,
      );
      if (tasking && m.workItemId) {
        await this.finishTasking(run, this.areaNamed(m.areaName), m.workItemId);
      }
      if (run.kind === 'test') {
        await this.linkTestPage(run);
      }
    });
  }

  // ---------- Work items ----------

  private areaNamed(name?: string): TrackerArea {
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
    const chosen = areas.find((a) => a.name === name) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
    if (!chosen) {
      throw new Error('No work tracking board configured. Add one in Settings > Work tracking.');
    }
    return chosen;
  }

  private tracker(area: TrackerArea): Tracker {
    return trackerFor(area);
  }

  async loadWorkItems(area: TrackerArea, view?: WorkItemViewKind, iterationId?: string): Promise<WorkItemSnapshot> {
    return this.tracker(area).load(view, iterationId);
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

  private workItemBatch(area: TrackerArea, ids: number[]): Promise<WorkItem[]> {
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
  private async movePrWorkItem(run: Run, target: 'review' | 'closed'): Promise<string> {
    const id = run.meta.workItemId!;
    const area = this.areaNamed(run.meta.areaName);
    const wi = await this.workItem(area, id);
    if (!wi) {
      throw new Error(`work item ${id} not found`);
    }
    const fields = progressFields(wi, await this.workItemStates(area, wi.type), target, area.stateAfterPullRequest);
    if (!fields.state) {
      return '';
    }
    await this.updateWorkItem(area, id, fields);
    return fields.state;
  }

  private async onPullRequestOpened(run: Run): Promise<void> {
    if (!run.meta.prUrl || !run.meta.workItemId) {
      return;
    }
    try {
      const state = await this.movePrWorkItem(run, 'review');
      run.push('system', state ? `#${run.meta.workItemId} moved to ${state}.` : `#${run.meta.workItemId} state unchanged.`);
    } catch (e) {
      run.push('system', `Could not move #${run.meta.workItemId} to review: ${errorMessage(e)}`);
    }
  }

  /** Closes the work item of finished implement runs once their GitHub pull request is merged; publish runs leave the story open. */
  private async watchPullRequests(): Promise<void> {
    const rows = all<{ id: string; url: string }>(
      `SELECT id, json_extract(meta, '$.prUrl') AS url FROM runs
       WHERE kind = 'implement' AND status = 'done' AND json_extract(meta, '$.prUrl') IS NOT NULL
         AND json_extract(meta, '$.workItemId') IS NOT NULL AND json_extract(meta, '$.prFinal') IS NULL AND updated_at > ?`,
      Date.now() - PR_WATCH_DAYS * 86_400_000,
    );
    if (!rows.length) {
      return;
    }
    let labels: Awaited<ReturnType<typeof prLabels>>;
    try {
      labels = await prLabels(rows.map((r) => r.url));
    } catch (e) {
      console.warn(`Pull request watch: ${errorMessage(e)}`);
      return;
    }
    for (const row of rows) {
      const label = labels[row.url];
      const run = label === 'merged' || label === 'closed' ? this.get(row.id) : undefined;
      if (!run || run.status !== 'done') {
        continue;
      }
      if (label === 'closed') {
        run.meta.prFinal = 'closed';
        run.push('system', `Pull request closed without merging; #${run.meta.workItemId} state unchanged.`);
        continue;
      }
      try {
        const state = await this.movePrWorkItem(run, 'closed');
        run.meta.prFinal = 'merged';
        run.push('system', `Pull request merged${state ? `: #${run.meta.workItemId} moved to ${state}` : ''}.`);
      } catch (e) {
        console.warn(`[run ${run.id}] Could not close #${run.meta.workItemId}: ${errorMessage(e)}`);
      }
    }
  }

  private activeFor(workItemId: number, kind: RunKind): Run | undefined {
    return [...this.runs.values()].find((r) => r.kind === kind && r.meta.workItemId === workItemId && ACTIVE.includes(r.status));
  }

  private promptContext(area: TrackerArea, wi: WorkItem, branch = '', baseBranch = ''): PromptContext {
    return { workItem: wi, branch, baseBranch, trackerContext: trackerContext(area), stateAfterPullRequest: area.stateAfterPullRequest || 'Resolved' };
  }

  /**
   * `shared`: the task is coded on the branch of that story (one pull request for the story later);
   * its commits are pushed without opening a pull request.
   */
  async startImplement(area: TrackerArea, workItemId: number, repo: RepoConfig, mode: ImplementMode = 'container', model?: string, shared?: { storyId: number }): Promise<Run> {
    const existing = this.activeFor(workItemId, 'implement');
    if (existing) {
      return existing;
    }
    if (mode !== 'container' && !config.hostWorkspace) {
      throw new Error('Local implement modes need your local folder mounted into the container (HOST_WORKSPACE_PATH, see the README).');
    }
    const wi = await this.tracker(area).item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const parent = wi.parentId ? await this.tracker(area).item(wi.parentId) : undefined;
    const branch = `${settings.get<string>('git.branchPrefix', '')}${branchRef(shared ? ((await this.workItem(area, shared.storyId)) ?? { id: shared.storyId }) : wi)}`;
    const run = this.create('implement', `${mode === 'vscode' ? 'VS Code hand-off: ' : ''}#${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      model,
      servers: this.defaultServers(),
      aliases: this.aliases(),
      ...workItemMeta(wi, parent),
      areaName: area.name,
      repo: repo.name,
      branch,
      implementMode: mode,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void this.execute(run, async () => {
      run.setStatus('coding');
      await this.pickUpWorkItem(run, area, wi);
      run.push('system', `Preparing ${repo.name} for branch ${branch}...`);
      const checkout = await (mode === 'container' ? ensureBranchCheckout : ensureHostCheckout)(repo, branch);
      const base = checkout.base;
      run.meta.cwd = checkout.dir;
      run.meta.hostPath = toHostPath(checkout.dir);
      run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
      run.push('system', `Checkout ready: ${run.meta.hostPath ?? checkout.dir} (base ${base}). ${checkout.note}`);
      run.meta.baseBranch = base;
      const ctx = { ...this.promptContext(area, wi, branch, base), parent, sharedBranch: !!shared };
      if (mode === 'vscode') {
        const name = `wi-${wi.id}`;
        writeHandoffPrompt(run.meta.cwd, name, handoffPrompt(ctx));
        run.meta.promptFile = `.github/prompts/${name}.prompt.md`;
        run.meta.summary = `Open the folder in VS Code, then in Copilot Chat (Agent mode) run /${name}.`;
        run.push(
          'system',
          [
            `Ready for VS Code: ${run.meta.hostPath}`,
            `1. Click "Open in VS Code" above.`,
            `2. In Copilot Chat, Agent mode, type /${name} (prompt file ${run.meta.promptFile}, ignored by git).`,
            '3. Review, test, then push and open the pull request yourself (or ask Copilot to).',
          ].join('\n'),
        );
        return;
      }
      const coder = await this.openSession(run);
      await run.turn(coder, coderPrompt(ctx));
      const cycles = settings.get<number>('agents.maxReviewCycles', 1);
      for (let cycle = 1; cycle <= cycles; cycle++) {
        run.setStatus('reviewing');
        run.review = undefined;
        const reviewer = await this.openSession(run, { agent: 'code-reviewer', readOnly: true });
        try {
          await run.turn(reviewer, reviewerPrompt(ctx, cycle));
        } finally {
          reviewer.dispose();
          run.sessions.delete(reviewer);
        }
        // Set by the reviewer through the bridge while the turn runs.
        const review = run.review as ReviewResult | undefined;
        if (!review) {
          run.push('system', 'The reviewer did not submit a structured review; continuing.');
          break;
        }
        run.push('system', `Review ${review.verdict}: ${review.summary} (${review.findings.length} finding(s))`);
        if (review.verdict === 'approve' && !review.findings.some((f) => f.severity === 'blocker' || f.severity === 'major')) {
          break;
        }
        run.setStatus('fixing');
        await run.turn(coder, fixerPrompt(ctx, review));
      }
      run.setStatus('publishing');
      await run.turn(coder, shared ? pushPrompt(ctx) : publisherPrompt(ctx));
      if (!shared) {
        await this.onPullRequestOpened(run);
      }
    });
    return run;
  }

  /** Sets the work item to Active and assigns it to you in Azure DevOps; never blocks the run. */
  private async pickUpWorkItem(run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    try {
      const [team, states] = await Promise.all([this.teamMembers(area), this.workItemStates(area, wi.type)]);
      const fields = pickUpFields(wi, states, team.me);
      if (Object.keys(fields).length) {
        await this.updateWorkItem(area, wi.id, fields);
      }
      run.push('system', `#${wi.id} set to ${fields.state ?? wi.state}, ${team.me ? `assigned to ${team.me.name}` : 'assignee unchanged (could not tell who you are)'}.`);
    } catch (e) {
      run.push('system', `Could not set #${wi.id} to Active and assign it to you: ${errorMessage(e)}`);
    }
  }

  /** Opens the single pull request of a story whose tasks were coded on its shared branch. */
  async startPublish(area: TrackerArea, storyId: number, taskIds: number[], repo: RepoConfig, model?: string): Promise<Run> {
    const existing = this.activeFor(storyId, 'publish');
    if (existing) {
      return existing;
    }
    const [story, ...tasks] = await Promise.all([storyId, ...taskIds].map((id) => this.tracker(area).item(id)));
    if (!story) {
      throw new Error(`Work item ${storyId} not found`);
    }
    const branch = `${settings.get<string>('git.branchPrefix', '')}${branchRef(story)}`;
    const run = this.create('publish', `Pull request: #${story.id} ${story.title}`, {
      engine: codingAgent(),
      model,
      servers: this.defaultServers(),
      aliases: this.aliases(),
      ...workItemMeta(story),
      areaName: area.name,
      repo: repo.name,
      branch,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void this.execute(run, async () => {
      run.setStatus('publishing');
      run.push('system', `Preparing ${repo.name} on branch ${branch}...`);
      const checkout = await ensureBranchCheckout(repo, branch);
      run.meta.baseBranch = checkout.base;
      run.meta.cwd = checkout.dir;
      run.meta.hostPath = toHostPath(checkout.dir);
      run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
      run.push('system', `Checkout ready: ${run.meta.hostPath ?? checkout.dir} (base ${checkout.base}). ${checkout.note}`);
      const ctx = this.promptContext(area, story, branch, checkout.base);
      const coder = await this.openSession(run);
      await run.turn(coder, storyPublisherPrompt(ctx, tasks.filter((t): t is WorkItem => !!t)));
      await this.onPullRequestOpened(run);
    });
    return run;
  }

  async startSubtask(area: TrackerArea, workItemId: number, auto = false, instructions?: string): Promise<Run> {
    const existing = this.activeFor(workItemId, 'subtask');
    if (existing) {
      return existing;
    }
    const wi = await this.tracker(area).item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const children = await this.storyChildren(area, wi.id);
    let mode: EstimateMode = 'implementation';
    let marker: TaskingMarker | undefined;
    if (isUserStory(wi)) {
      marker = taskingMarker(await this.storyComments(area, wi.id));
      if (auto) {
        const decision = estimateMode(wi, children, marker);
        if ('skip' in decision) {
          throw new Error(`#${wi.id}: ${decision.skip}.`);
        }
        mode = decision.mode;
      } else if (marker === 'tasked') {
        throw new Error(`#${wi.id} was already tasked by Orrery. To task it again, delete its "${TASKED_MARKER}" comment in Azure DevOps.`);
      } else {
        mode = 'tasking';
      }
    }
    const run = this.createSubtaskRun(area, wi, auto, mode, children, marker === 'placeholder' ? placeholderTask(children)?.id : undefined);
    run.meta.instructions = auto ? undefined : instructions?.trim().slice(0, MAX_INSTRUCTIONS) || undefined;
    // The tasking agent sets the process task efforts itself (by complexity); prefilling them would stop it.
    const prefill = mode === 'tasking' ? Promise.resolve(0) : this.fillProcessEstimates(area, async () => children);
    void prefill.finally(() => run.status === 'queued' && this.executeSubtask(run, area, wi));
    return run;
  }

  private async storyChildren(area: TrackerArea, id: number): Promise<WorkItem[]> {
    const children = await this.tracker(area).children(id);
    return children.filter((c) => c.state.toLowerCase() !== 'removed');
  }

  private storyComments(area: TrackerArea, id: number): Promise<string[]> {
    return this.tracker(area).comments(id);
  }

  /** Marker comments of the given stories, a few at a time, and the stories whose comments could not be read. */
  private async markersFor(area: TrackerArea, stories: WorkItem[]): Promise<{ markers: Map<number, TaskingMarker>; unreadable: Set<number> }> {
    const markers = new Map<number, TaskingMarker>();
    const unreadable = new Set<number>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < stories.length) {
        const story = stories[next++];
        try {
          const marker = taskingMarker(await this.storyComments(area, story.id));
          if (marker) {
            markers.set(story.id, marker);
          }
        } catch (e) {
          console.warn(`Could not read the comments of #${story.id}: ${errorMessage(e)}`);
          unreadable.add(story.id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, stories.length) }, worker));
    return { markers, unreadable };
  }

  /** Once the tasking agent created (or reshaped) tasks: posts the marker comment, then removes the Tasking task after a real tasking. */
  private async finishTasking(run: Run, area: TrackerArea, id: number): Promise<void> {
    const t = run.meta.tasking;
    if (!t || t.marked) {
      return;
    }
    const children = await this.storyChildren(area, id);
    const changed = devTasks(children).filter((c) => !t.before.some((b) => b.id === c.id && b.title === c.title));
    if (changed.length === 0) {
      run.push('system', 'No task was created or changed, so no Orrery marker comment was added.');
      return;
    }
    const marker: TaskingMarker = t.mode === 'placeholder' ? 'placeholder' : 'tasked';
    const html = markerComment(marker, changed, new Date().toISOString().slice(0, 10));
    await this.tracker(area).addComment(id, html);
    t.marked = true;
    run.push('system', `Added the ${marker === 'tasked' ? TASKED_MARKER : PLACEHOLDER_MARKER} comment to #${id}.`);
    if (marker === 'tasked') {
      for (const tasking of children.filter((c) => c.type.toLowerCase() === 'task' && /^tasking$/i.test(c.title.trim()) && isOpenState(c.state))) {
        await this.updateWorkItem(area, tasking.id, { state: 'Removed' });
        run.push('system', `Set Tasking task #${tasking.id} to Removed.`);
      }
    }
    this.save(run);
  }

  /** Process tasks (Deploy, tests, Done...) keep only Remaining hours from the template; copy them into Original Estimate. Never blocks tasking. */
  private async fillProcessEstimates(area: TrackerArea, load: () => Promise<WorkItem[]>): Promise<number> {
    let filled = 0;
    try {
      for (const { id, hours } of processEstimatesToFill(await load())) {
        await this.updateWorkItem(area, id, { originalEstimate: String(hours) });
        filled++;
      }
    } catch (e) {
      console.warn(`Could not fill the original estimates: ${errorMessage(e)}`);
    }
    return filled;
  }

  private createSubtaskRun(area: TrackerArea, wi: WorkItem, auto: boolean, mode: EstimateMode = 'implementation', children: WorkItem[] = [], placeholderId?: number): Run {
    return this.create('subtask', `${auto ? 'Estimating' : 'Subtasking'} #${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      servers: this.defaultServers(),
      aliases: this.aliases(),
      ...workItemMeta(wi),
      areaName: area.name,
      auto: auto || undefined,
      tasking: mode === 'implementation' ? undefined : { mode, before: devTasks(children).map((c) => ({ id: c.id, title: c.title })), placeholderId },
    });
  }

  private executeSubtask(run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    const auto = !!run.meta.auto;
    const tasking = run.meta.tasking;
    return this.execute(run, async () => {
      run.setStatus('subtasking');
      const ctx = this.promptContext(area, wi);
      if (!tasking) {
        const session = await this.openSession(run, { agent: 'subtasker', readOnly: true });
        await run.turn(session, auto ? estimatorPrompt(ctx) : subtaskerPrompt(ctx, false, run.meta.instructions), !auto);
        return;
      }
      const mode: TaskingMode = tasking.mode === 'placeholder' ? 'placeholder' : auto ? 'unattended' : 'interactive';
      const placeholder = tasking.before.find((b) => b.id === tasking.placeholderId);
      const session = await this.openSession(run, { agent: 'tasker', readOnly: true });
      await run.turn(session, taskerPrompt(ctx, mode, placeholder, run.meta.instructions), !auto);
      await this.finishTasking(run, area, wi.id);
    });
  }

  /** Queues one unattended tasking run per sprint item that needs tasks (full tasking, placeholder or Implementation task); a few run at a time. */
  async startSprintEstimate(area: TrackerArea, iterationId?: string): Promise<{ started: number; filled: number; skipped: { id: number; reason: string }[] }> {
    const snapshot = await this.loadWorkItems(area, 'sprint', iterationId);
    const stories = estimateCandidates(snapshot.items, area.workItemTypes).filter((w) => isUserStory(w) && isOpenState(w.state));
    const { markers, unreadable } = await this.markersFor(area, stories);
    const selection = selectForEstimate(snapshot.items, area.workItemTypes, markers);
    // Without its comments a story might already be tasked: skip it rather than risk duplicate tasks.
    const pick = selection.pick.filter((p) => !unreadable.has(p.item.id));
    const skipped = [...selection.skipped, ...[...unreadable].map((id) => ({ id, reason: 'comments could not be read' }))];
    const tasked = new Set(pick.filter((p) => p.mode === 'tasking').map((p) => p.item.id));
    const filled = await this.fillProcessEstimates(area, async () => snapshot.items.filter((w) => !w.parentId || !tasked.has(w.parentId)));
    const children = (id: number): WorkItem[] => snapshot.items.filter((w) => w.parentId === id);
    const queue = pick
      .filter((p) => !this.activeFor(p.item.id, 'subtask'))
      .map(({ item, mode }) => ({
        wi: item,
        run: this.createSubtaskRun(area, item, true, mode, children(item.id), markers.get(item.id) === 'placeholder' ? placeholderTask(children(item.id))?.id : undefined),
      }));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const { wi, run } = queue[next++];
        if (run.status === 'queued') {
          await this.executeSubtask(run, area, wi);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(SPRINT_ESTIMATE_PARALLEL, queue.length) }, worker));
    return { started: queue.length, filled, skipped };
  }

  async startTest(area: TrackerArea, workItemId: number, environment: TestEnvironment, repo?: RepoConfig, retest?: TestRequest['retest']): Promise<Run> {
    const existing = this.activeFor(workItemId, 'test');
    if (existing) {
      return existing;
    }
    const service = this.tracker(area);
    const wi = await service.item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const story = wi.parentId ? await service.item(wi.parentId) : undefined;
    const siblings = story ? (await service.children(story.id)).filter((s) => s.id !== wi.id) : [];
    const linkTargets = [wi, ...(story ? [story] : []), ...siblings];
    const artifactLinks = (await Promise.all(linkTargets.map(async (t) => (await service.links(t.id)).map((l) => ({ workItemId: t.id, ...l }))))).flat();
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => ({ name: r.name, path: repoPath(r), remote: r.url }));
    const label = environment === 'dev' ? 'Technical test' : environment === 'local' ? 'Local test' : 'FA test';
    const run = this.create('test', `${retest ? `Re-test ${retest.cycle}: ` : ''}${label} #${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      servers: this.defaultServers(),
      aliases: this.aliases(),
      ...workItemMeta(wi, story),
      areaName: area.name,
      environment,
      repo: repo?.name,
    });
    const environments = { ...TEST_ENVIRONMENTS, ...settings.get('tests.environments', TEST_ENVIRONMENTS) };
    // The agent's own folder (scripts, results, patched copies); local tests also open the feature checkout.
    run.meta.workFolderUrl = vscodeContainerUrl(run.meta.cwd);
    run.meta.vscodeUrl = run.meta.workFolderUrl;
    void this.execute(run, async () => {
      run.setStatus('testing');
      await this.pickUpWorkItem(run, area, wi);
      let local;
      if (environment === 'local' && repo) {
        run.push('system', `Fetching ${repo.name} to test the latest feature branch...`);
        const repoDir = await ensureRepo(repo);
        const prefix = settings.get<string>('git.branchPrefix', '');
        const searched = [wi, ...(story ? [story] : []), ...siblings].map((t) => `${prefix}${branchRef(t)}`);
        const branch = await firstRemoteBranch(repoDir, searched);
        const checkout = branch ? await (config.hostWorkspace ? ensureHostTestCheckout(repo, branch) : ensureTestCheckout(repoDir, repo.name, branch)) : undefined;
        local = { repo: repo.name, repoDir, branch, checkoutDir: checkout?.dir, commit: checkout?.commit, searched };
        run.push('system', checkout ? `Testing origin/${branch} at ${checkout.commit} in ${checkout.dir}` : `No branch named ${searched.join(' / ')} on origin; the agent will look for it from the pull requests.`);
        if (checkout) {
          run.meta.hostPath = toHostPath(checkout.dir);
          run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        }
      }
      const portals = testPortalsFor(environment);
      const ctx = { ...this.promptContext(area, wi), test: { environment, story, siblings, artifactLinks, repos, local, portals, retest, date: new Date().toISOString().slice(0, 10) } };
      const session = await this.openSession(run, { agent: 'technical-tester' });
      await run.turn(session, testerPrompt(ctx, environments));
      if (!run.reported) {
        run.push('system', 'The agent ended without reporting a result. Check this transcript and the Confluence page.');
      }
      await this.linkTestPage(run);
    });
    return run;
  }

  /**
   * Adds the reported Confluence page as a Hyperlink on the Technical test (or FA test) task, else on the tested task,
   * and a comment with the link, since Hyperlinks only show in the Links tab.
   */
  private async linkTestPage(run: Run): Promise<void> {
    const { pageUrl, workItemId, environment, outcome } = run.meta;
    if (!pageUrl || !workItemId || environment === 'local') {
      return;
    }
    if (!/^https:\/\//i.test(pageUrl)) {
      run.push('system', `Not linking the test page: "${pageUrl}" is not an https URL.`);
      return;
    }
    const staging = environment === 'staging';
    const pattern = staging ? /\bfa\s*test/i : /technical\s*test/i;
    try {
      const area = this.areaNamed(run.meta.areaName);
      const wi = await this.workItem(area, workItemId);
      if (!wi) {
        throw new Error(`work item ${workItemId} not found`);
      }
      const siblings = !pattern.test(wi.title) && wi.parentId ? await this.storyChildren(area, wi.parentId) : [];
      const target = pattern.test(wi.title) ? wi : (siblings.find((s) => s.id !== wi.id && pattern.test(s.title)) ?? wi);
      const comment = staging ? 'FA test page' : 'Technical test page';
      const added = await this.tracker(area).addLink(target.id, pageUrl, comment);
      run.push('system', added ? `Linked the test page to #${target.id}.` : `#${target.id} already links the test page.`);
      const label = `${run.title.startsWith('Re-test') ? run.title.split(':')[0] : comment}${outcome ? ` (${outcome})` : ''}`;
      const html = testPageComment(label, pageUrl, run.meta.summary);
      const existing = await this.tracker(area).comments(target.id);
      if (existing.some((c) => c.includes(escapeHtml(pageUrl)) && c.includes(escapeHtml(label)))) {
        return;
      }
      await this.addWorkItemComment(area, target.id, html);
      run.push('system', `Commented the test page link on #${target.id}.`);
    } catch (e) {
      run.push('system', `Could not link the test page to the work item: ${errorMessage(e)}`);
    }
  }

  // ---------- Automations ----------

  startAutomation(spec: AutomationSpec, lastRunAt?: number, onEnd?: (run: Run) => Promise<void>): Run {
    const engine = spec.engine ?? this.engineSettings().default;
    const servers = spec.servers.length ? spec.servers : this.defaultServers();
    const run = this.create('automation', `${spec.name} - ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, {
      engine,
      servers,
      aliases: this.aliases(),
      agent: spec.agent || undefined,
      automationId: spec.id,
      writePolicy: spec.writePolicy,
    });
    const timer = setTimeout(
      () => {
        if (ACTIVE.includes(run.status)) {
          run.push('system', `Timed out after ${spec.timeoutMinutes} minutes.`);
          void run.stop();
        }
      },
      Math.max(1, spec.timeoutMinutes) * 60_000,
    );
    void this.execute(
      run,
      async () => {
        run.setStatus('running');
        const instructions = automationInstructions(spec.name, spec.writePolicy);
        const session = await this.openSession(run, { agent: spec.agent || undefined, instructions });
        await run.turn(session, this.withPreamble(run, instructions, fillTemplate(spec.prompt, lastRunAt)));
      },
      async () => {
        clearTimeout(timer);
        await onEnd?.(run);
      },
    );
    return run;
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

  startMonitoring(input: { reportId: string; title: string; prompt: string; servers: string[]; timeoutMinutes: number }, onEnd: (run: Run) => Promise<void>): Run {
    const run = this.create('monitoring', input.title, {
      engine: codingAgent(),
      servers: input.servers,
      aliases: this.aliases(),
      writePolicy: 'deny',
      monitoringReportId: input.reportId,
    });
    const timer = setTimeout(
      () => {
        if (ACTIVE.includes(run.status)) {
          run.push('system', `Timed out after ${input.timeoutMinutes} minutes.`);
          void run.stop();
        }
      },
      input.timeoutMinutes * 60_000,
    );
    void this.execute(
      run,
      async () => {
        run.setStatus('running');
        const session = await this.openSession(run, { readOnly: true });
        await run.turn(session, input.prompt);
        if (!run.report && !run.stopped) {
          // One reminder: agents sometimes answer in text instead of calling the tool.
          await run.turn(session, 'You have not called `submit_report` yet. Call it now with the structured report of everything you found.');
        }
      },
      async () => {
        clearTimeout(timer);
        await onEnd(run);
      },
    );
    return run;
  }

  /** Delegates a monitoring finding to Copilot: worktree, fix with tests, review, pull request. */
  async startFix(
    input: { reportId: string; finding: Finding; repo: RepoConfig },
    onEnd: (run: Run) => Promise<void>,
  ): Promise<Run> {
    const { finding, repo } = input;
    const existing = [...this.runs.values()].find((r) => r.kind === 'fix' && r.meta.monitoringReportId === input.reportId && r.meta.findingId === finding.id && ACTIVE.includes(r.status));
    if (existing) {
      return existing;
    }
    const branch = `${settings.get<string>('git.branchPrefix', '')}monitoring-fix/${finding.service.replace(/[^\w.-]+/g, '-').slice(0, 40)}-${newId().slice(-6)}`;
    const run = this.create('fix', `Fix: ${finding.title}`, {
      engine: codingAgent(),
      servers: this.defaultServers(),
      aliases: this.aliases(),
      repo: repo.name,
      branch,
      monitoringReportId: input.reportId,
      findingId: finding.id,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void this.execute(
      run,
      async () => {
        run.setStatus('coding');
        run.push('system', `Preparing ${repo.name} and worktree for branch ${branch}...`);
        const checkout = await ensureBranchCheckout(repo, branch);
        const base = checkout.base;
        run.meta.baseBranch = base;
        run.meta.cwd = checkout.dir;
        run.meta.hostPath = toHostPath(checkout.dir);
        run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        const coder = await this.openSession(run);
        await run.turn(coder, fixCoderPrompt(finding, branch, base));
        for (let cycle = 1; cycle <= settings.get<number>('agents.maxReviewCycles', 1); cycle++) {
          run.setStatus('reviewing');
          run.review = undefined;
          const reviewer = await this.openSession(run, { agent: 'code-reviewer', readOnly: true });
          try {
            await run.turn(reviewer, fixReviewerPrompt(finding, branch, base));
          } finally {
            reviewer.dispose();
            run.sessions.delete(reviewer);
          }
          const review = run.review as ReviewResult | undefined;
          if (!review || (review.verdict === 'approve' && !review.findings.some((f) => f.severity === 'blocker' || f.severity === 'major'))) {
            break;
          }
          run.push('system', `Review ${review.verdict}: ${review.summary}`);
          run.setStatus('fixing');
          await run.turn(
            coder,
            ['A reviewer requested changes. Fix every blocker and major finding, update the tests, run them and commit locally. Do not push yet.', `Review summary: ${review.summary}`, JSON.stringify(review.findings, null, 2)].join('\n'),
          );
        }
        run.setStatus('publishing');
        await run.turn(coder, fixPublisherPrompt(finding, branch, base));
      },
      () => onEnd(run),
    );
    return run;
  }

  /** Auto-pilot: brings a pull request branch up to date with its base, fixes conflicts, failing checks and review comments, pushes, and replies to each comment. */
  async startAutopilot(
    input: { workItemId?: number; areaName?: string; repo: RepoConfig; branch: string; prUrl: string; prompt: string; model?: string },
    onEnd: (run: Run) => Promise<void>,
  ): Promise<Run> {
    const { repo, branch } = input;
    const run = this.create('autopilot', `Auto-pilot: ${input.prUrl.replace('https://github.com/', '')}`, {
      engine: codingAgent(),
      model: input.model,
      servers: this.defaultServers(),
      aliases: this.aliases(),
      workItemId: input.workItemId,
      areaName: input.areaName,
      repo: repo.name,
      branch,
      prUrl: input.prUrl,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void this.execute(
      run,
      async () => {
        run.setStatus('fixing');
        run.push('system', `Preparing ${repo.name} on the pull request branch ${branch}...`);
        const checkout = await ensureBranchCheckout(repo, branch);
        run.meta.baseBranch = checkout.base;
        run.meta.cwd = checkout.dir;
        run.meta.hostPath = toHostPath(checkout.dir);
        run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        const coder = await this.openSession(run);
        await run.turn(coder, input.prompt);
      },
      () => onEnd(run),
    );
    return run;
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
