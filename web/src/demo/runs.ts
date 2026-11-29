/**
 * Simulated agent runs: scripted transcripts streamed over `run` events exactly like the server publishes them,
 * with tool calls, thoughts, progress, questions and permission prompts the user can answer.
 */
import type { ChatMessage, RunMeta, RunSnapshot, SessionLeaf, SessionNode, ToolActivity } from '../types';
import { DemoHttpError, route } from './router';
import { emit, MINUTE, newId, notify, sleep } from './util';

export type RunKind = RunSnapshot['kind'];

export type Step =
  | { say: string; pause?: number }
  | { think: string; pause?: number }
  | { system: string; pause?: number }
  | { tool: string; category?: string; detail?: string; output?: string; ms?: number; fail?: boolean }
  | { status: string; activity?: string; pause?: number }
  | { progress: string; done?: number; total?: number; pause?: number }
  | { meta: Partial<RunMeta> }
  /** Waits for the user's reply (needsInput); `then` picks the follow-up steps from the reply. */
  | { ask: string; then?: (reply: string) => Step[] }
  /** Waits for allow/deny; `denied` replaces the rest of the script when denied. */
  | { permission: string; denied?: Step[] }
  | { console: string }
  | { browser: string; detail?: string; svg: string; pause?: number }
  | { run: () => void | Promise<void> }
  | { wait: number };

export interface RunSpec {
  kind: RunKind;
  title: string;
  meta?: Partial<RunMeta>;
  /** First user message (chats). */
  prompt?: string;
  script: Step[];
  /** Status once the script ends: chats go idle, the other kinds end done. */
  endStatus?: string;
  /** Script for every later user message of the run; defaults to a short acknowledgement. */
  onMessage?: (text: string) => Step[];
}

interface BrowserFrame {
  n: number;
  at: number;
  action: string;
  detail?: string;
  mimeType: string;
  src?: string;
}

interface DemoRun {
  snapshot: RunSnapshot;
  transcript: ChatMessage[];
  console: string;
  frames: BrowserFrame[];
  spec?: RunSpec;
  stopped: boolean;
  pendingReply?: (text: string) => void;
  pendingPermission?: (allow: boolean) => void;
}

const runs = new Map<string, DemoRun>();
const ACTIVE = ['queued', 'running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking', 'needsInput'];
/** Speeds up the scripts; demos should feel live without making the audience wait. */
const SPEED = 1;

function publish(run: DemoRun, indexes: number[] = []): void {
  run.snapshot.updatedAt = Date.now();
  run.snapshot.messageCount = run.transcript.length;
  emit('run', { snapshot: { ...run.snapshot }, messages: indexes.map((i) => ({ i, m: run.transcript[i] })) });
}

function push(run: DemoRun, m: ChatMessage): number {
  run.transcript.push(m);
  return run.transcript.length - 1;
}

function makeRun(kind: RunKind, title: string, status: string, meta: Partial<RunMeta>, createdAt = Date.now()): DemoRun {
  const id = newId('run');
  const run: DemoRun = {
    snapshot: {
      id,
      kind,
      title,
      status,
      meta: { engine: 'copilot', model: 'claude-sonnet-4.5', servers: [], cwd: `/data/runs/${id}`, ...meta },
      messageCount: 0,
      createdAt,
      updatedAt: createdAt,
    },
    transcript: [],
    console: '',
    frames: [],
    stopped: false,
  };
  runs.set(id, run);
  return run;
}

/** A finished (or waiting) run with a ready-made transcript, for history. */
export function seedRun(spec: {
  kind: RunKind;
  title: string;
  status: string;
  meta?: Partial<RunMeta>;
  transcript: Omit<ChatMessage, 'ts'>[];
  at: number;
  question?: string;
  onMessage?: RunSpec['onMessage'];
}): RunSnapshot {
  const run = makeRun(spec.kind, spec.title, spec.status, spec.meta ?? {}, spec.at - 4 * MINUTE);
  spec.transcript.forEach((m, i) => run.transcript.push({ ...m, ts: run.snapshot.createdAt + i * 20_000 }));
  run.snapshot.updatedAt = spec.at;
  run.snapshot.messageCount = run.transcript.length;
  run.snapshot.question = spec.question;
  run.spec = { kind: spec.kind, title: spec.title, script: [], onMessage: spec.onMessage };
  if (spec.status === 'needsInput') {
    run.pendingReply = (text) => void continueWith(run, (spec.onMessage ?? defaultReply)(text), 'idle');
  }
  return run.snapshot;
}

const defaultReply = (text: string): Step[] => [
  { think: `The user wrote: "${text.slice(0, 80)}". Checking what changes.` },
  { say: 'Noted. In demo mode the agent is simulated, so this is where it would carry on with your instructions using the same MCP servers and tools.' },
];

/** Starts a scripted run and streams it; returns its first snapshot. */
export function startRun(spec: RunSpec): RunSnapshot {
  const run = makeRun(spec.kind, spec.title, 'queued', spec.meta ?? {});
  run.spec = spec;
  if (spec.prompt) {
    push(run, { role: 'user', text: spec.prompt, ts: Date.now() });
    run.snapshot.meta.lastUserAt = Date.now();
  }
  publish(
    run,
    run.transcript.map((_, i) => i),
  );
  void continueWith(run, spec.script, spec.endStatus ?? (spec.kind === 'chat' ? 'idle' : 'done'));
  return { ...run.snapshot };
}

async function streamText(run: DemoRun, role: 'agent' | 'thought', text: string): Promise<void> {
  const i = push(run, { role, text: '', ts: Date.now() });
  const words = text.split(/(\s+)/);
  const chunk = Math.max(3, Math.ceil(words.length / 18));
  for (let w = 0; w < words.length && !run.stopped; w += chunk) {
    run.transcript[i] = { ...run.transcript[i], text: words.slice(0, w + chunk).join('') };
    publish(run, [i]);
    await sleep(45 * SPEED);
  }
  run.transcript[i] = { ...run.transcript[i], text };
  publish(run, [i]);
}

async function continueWith(run: DemoRun, steps: Step[], endStatus: string): Promise<void> {
  if (run.snapshot.status === 'queued' || run.snapshot.status === 'idle' || run.snapshot.status === 'needsInput') {
    await sleep(400 * SPEED);
    run.snapshot.status = run.snapshot.kind === 'implement' ? 'coding' : run.snapshot.kind === 'test' ? 'testing' : 'running';
    run.snapshot.question = undefined;
    publish(run);
  }
  for (let s = 0; s < steps.length; s++) {
    if (run.stopped) {
      return;
    }
    const step = steps[s];
    if ('say' in step) {
      await sleep((step.pause ?? 500) * SPEED);
      await streamText(run, 'agent', step.say);
    } else if ('think' in step) {
      await sleep((step.pause ?? 300) * SPEED);
      await streamText(run, 'thought', step.think);
    } else if ('system' in step) {
      await sleep((step.pause ?? 200) * SPEED);
      publish(run, [push(run, { role: 'system', text: step.system, ts: Date.now() })]);
    } else if ('tool' in step) {
      const tool: ToolActivity = {
        id: newId('tool'),
        title: step.tool,
        category: step.category ?? 'tool',
        status: 'in_progress',
        detail: step.detail,
        startedAt: Date.now(),
      };
      const i = push(run, { role: 'tool', text: '', ts: Date.now(), tool });
      run.snapshot.activity = step.tool;
      publish(run, [i]);
      await sleep((step.ms ?? 900) * SPEED);
      run.transcript[i] = { ...run.transcript[i], tool: { ...tool, status: step.fail ? 'failed' : 'completed', output: step.output, endedAt: Date.now() } };
      run.snapshot.activity = undefined;
      publish(run, [i]);
    } else if ('status' in step) {
      await sleep((step.pause ?? 200) * SPEED);
      run.snapshot.status = step.status;
      run.snapshot.activity = step.activity;
      publish(run);
    } else if ('progress' in step) {
      await sleep((step.pause ?? 200) * SPEED);
      run.snapshot.meta.progress = { text: step.progress, done: step.done, total: step.total };
      publish(run);
    } else if ('meta' in step) {
      Object.assign(run.snapshot.meta, step.meta);
      publish(run);
    } else if ('ask' in step) {
      const previous = run.snapshot.status;
      const i = push(run, { role: 'agent', text: step.ask, ts: Date.now() });
      run.snapshot.status = 'needsInput';
      run.snapshot.question = step.ask;
      publish(run, [i]);
      notifyWaiting(run, step.ask);
      const reply = await new Promise<string>((resolve) => (run.pendingReply = resolve));
      run.pendingReply = undefined;
      run.snapshot.status = previous;
      run.snapshot.question = undefined;
      publish(run);
      if (step.then) {
        steps = [...steps.slice(0, s + 1), ...step.then(reply), ...steps.slice(s + 1)];
      }
    } else if ('permission' in step) {
      const previous = run.snapshot.status;
      run.snapshot.status = 'needsInput';
      run.snapshot.permission = { id: newId('perm'), text: step.permission };
      publish(run);
      notifyWaiting(run, `Permission: ${step.permission}`);
      const allow = await new Promise<boolean>((resolve) => (run.pendingPermission = resolve));
      run.pendingPermission = undefined;
      run.snapshot.permission = undefined;
      run.snapshot.status = previous;
      publish(run, [push(run, { role: 'system', text: allow ? `Allowed: ${step.permission}` : `Denied: ${step.permission}`, ts: Date.now() })]);
      if (!allow && step.denied) {
        steps = [...steps.slice(0, s + 1), ...step.denied];
      }
    } else if ('console' in step) {
      run.console += step.console.endsWith('\n') ? step.console : `${step.console}\n`;
      await sleep(250 * SPEED);
    } else if ('browser' in step) {
      await sleep((step.pause ?? 700) * SPEED);
      const frame: BrowserFrame = {
        n: run.frames.length + 1,
        at: Date.now(),
        action: step.browser,
        detail: step.detail,
        mimeType: 'image/svg+xml',
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(step.svg)}`,
      };
      run.frames.push(frame);
      emit('live.browser', { id: run.snapshot.id, frame });
    } else if ('run' in step) {
      await step.run();
    } else if ('wait' in step) {
      await sleep(step.wait * SPEED);
    }
  }
  if (run.stopped) {
    return;
  }
  run.snapshot.status = endStatus;
  run.snapshot.activity = undefined;
  run.snapshot.meta.progress = undefined;
  run.snapshot.meta.endedAt = Date.now();
  publish(run);
  if (endStatus === 'idle' || endStatus === 'needsInput') {
    run.pendingReply = (text) => void continueWith(run, (run.spec?.onMessage ?? defaultReply)(text), 'idle');
  }
}

function notifyWaiting(run: DemoRun, body: string): void {
  notify({
    kind: 'agentInput',
    title: run.snapshot.title,
    body,
    link: run.snapshot.kind === 'chat' ? `/investigate/${run.snapshot.id}` : `/runs/${run.snapshot.id}`,
    tag: `run-${run.snapshot.id}`,
  });
}

export const getRun = (id: string): RunSnapshot | undefined => runs.get(id)?.snapshot;
export const listRuns = (): RunSnapshot[] => [...runs.values()].map((r) => r.snapshot).sort((a, b) => b.updatedAt - a.updatedAt);

// ---------- sessions tree (same grouping as server/runs/tree.ts) ----------

export interface TreeFlow {
  id: string;
  status: string;
  story: { id: number; title: string; url?: string };
}

let flowsProvider: () => TreeFlow[] = () => [];
let automationNames: () => Record<string, string> = () => ({});
export function setTreeSources(sources: { flows?: () => TreeFlow[]; automations?: () => Record<string, string> }): void {
  flowsProvider = sources.flows ?? flowsProvider;
  automationNames = sources.automations ?? automationNames;
}

const KIND_LABELS: Record<RunKind, string> = {
  chat: 'Chat',
  implement: 'Implement',
  subtask: 'Subtasking',
  test: 'Test',
  automation: 'Automation',
  monitoring: 'Monitoring',
  fix: 'Fix',
  autopilot: 'Auto-pilot',
  publish: 'Pull request',
  compare: 'Model comparison',
};

function node(key: string, label: string, type: SessionNode['type'], extra: Partial<SessionNode> = {}): SessionNode {
  return { key, label, type, children: [], runs: [], updatedAt: 0, waiting: 0, active: 0, archived: false, ...extra };
}

function leaf(r: RunSnapshot, label: string, detail?: string): SessionLeaf {
  return { id: r.id, kind: r.kind, label, detail, title: r.title, status: r.status, updatedAt: r.updatedAt, archived: r.meta.archived || undefined };
}

const family = (l: SessionLeaf): SessionLeaf[] => [l, ...(l.forks ?? []).flatMap(family)];
const latest = (l: SessionLeaf): number => Math.max(...family(l).map((f) => f.updatedAt));

function sortLeaves(list: SessionLeaf[]): void {
  list.sort((a, b) => latest(b) - latest(a));
  list.forEach((l) => l.forks && sortLeaves(l.forks));
}

function rollUp(n: SessionNode): void {
  n.children.forEach(rollUp);
  sortLeaves(n.runs);
  if (!n.children.some((c) => c.type === 'group')) {
    n.children.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  const busy = (s: string): boolean => ACTIVE.includes(s) && s !== 'needsInput';
  const all = n.runs.flatMap(family);
  n.updatedAt = Math.max(0, ...all.map((r) => r.updatedAt), ...n.children.map((c) => c.updatedAt));
  n.waiting = all.filter((r) => r.status === 'needsInput').length + n.children.reduce((s, c) => s + c.waiting, 0);
  n.active = all.filter((r) => busy(r.status)).length + n.children.reduce((s, c) => s + c.active, 0);
  const archived = [...all.map((r) => !!r.archived), ...n.children.map((c) => c.archived)];
  n.archived = archived.length > 0 && archived.every(Boolean);
}

export function buildTree(includeArchived: boolean): SessionNode[] {
  const list = listRuns().filter((r) => includeArchived || !r.meta.archived);
  const flows = new Map(flowsProvider().map((f) => [f.story.id, f]));
  const names = automationNames();
  const workItems = node('workitems', 'Work items', 'group');
  const tasking = node('tasking', 'Tasking', 'group');
  const chats = node('chats', 'Chats', 'group');
  const monitoring = node('monitoring', 'Monitoring', 'group');
  const automations = node('automations', 'Automations', 'group');
  const other = node('other', 'Other', 'group');
  const placed = new Map<number, SessionNode>();
  const byAutomation = new Map<string, SessionNode>();
  const ids = new Set(list.map((r) => r.id));
  const forks: RunSnapshot[] = [];
  const leaves = new Map<string, SessionLeaf>();
  const add = (n: SessionNode, r: RunSnapshot, label: string, detail?: string): void => {
    const l = leaf(r, label, detail);
    leaves.set(r.id, l);
    n.runs.push(l);
  };
  for (const r of list) {
    const m = r.meta;
    const home = m.workItemId && r.kind !== 'subtask' ? (m.workItemParent?.id ?? m.workItemId) : undefined;
    if (m.forkOf && ids.has(m.forkOf)) {
      forks.push(r);
    } else if (r.kind === 'subtask') {
      add(tasking, r, m.workItemTitle ?? r.title);
    } else if (home) {
      let n = placed.get(home);
      if (!n) {
        const isParent = home !== m.workItemId;
        const flow = flows.get(home);
        n = node(`wi:${home}`, (isParent ? m.workItemParent?.title : m.workItemTitle) ?? flow?.story.title ?? `AB#${home}`, 'workItem', {
          workItem: {
            id: home,
            type: isParent ? (m.workItemParent?.type ?? 'User Story') : m.workItemType,
            url: isParent ? m.workItemParent?.url : m.workItemUrl,
          },
          flow: flow && { id: flow.id, status: flow.status },
        });
        placed.set(home, n);
        workItems.children.push(n);
      }
      const label =
        r.title
          .split(/\s*AB#\d+/)[0]
          .replace(/:$/, '')
          .trim() || KIND_LABELS[r.kind];
      add(n, r, label, home !== m.workItemId ? (m.workItemTitle ?? `AB#${m.workItemId}`) : undefined);
    } else if (r.kind === 'chat') {
      add(chats, r, r.title);
    } else if (r.kind === 'automation') {
      const id = m.automationId ?? r.title;
      const name = names[id] ?? r.title.replace(/ - \d{4}-\d\d-\d\d.*$/, '');
      let n = byAutomation.get(id);
      if (!n) {
        n = node(`auto:${id}`, name, 'automation');
        byAutomation.set(id, n);
        automations.children.push(n);
      }
      add(n, r, r.title.startsWith(`${name} - `) ? r.title.slice(name.length + 3) : r.title);
    } else if (r.kind === 'monitoring' || r.kind === 'fix') {
      add(monitoring, r, r.title);
    } else {
      add(other, r, r.title);
    }
  }
  // Oldest first, so a fork of a fork finds its parent's leaf.
  for (const r of forks.sort((a, b) => a.createdAt - b.createdAt)) {
    const parent = leaves.get(r.meta.forkOf!);
    const l = leaf(r, r.title);
    leaves.set(r.id, l);
    if (parent) {
      (parent.forks ??= []).push(l);
    } else {
      chats.runs.push(l);
    }
  }
  const roots = [workItems, tasking, chats, monitoring, automations, other].filter((g) => g.key === 'chats' || g.runs.length || g.children.length);
  roots.forEach(rollUp);
  return roots;
}

// ---------- endpoints ----------

const need = (id: string): DemoRun => {
  const r = runs.get(id);
  if (!r) {
    throw new DemoHttpError(404, 'Run not found');
  }
  return r;
};

route('GET', '/api/runs', (req) => {
  const kind = req.query.get('kind');
  return listRuns()
    .filter((r) => !kind || r.kind === kind)
    .slice(0, Number(req.query.get('limit') ?? 100));
});
route('GET', '/api/runs/tree', (req) => buildTree(req.query.get('archived') === '1'));
route('GET', '/api/runs/:id', (req) => {
  const r = need(req.params.id);
  return { snapshot: { ...r.snapshot }, transcript: r.transcript };
});
route('GET', '/api/runs/:id/console', (req) => {
  const r = need(req.params.id);
  const offset = Number(req.query.get('offset') ?? 0);
  return { offset: r.console.length, text: r.console.slice(offset), skipped: false };
});
route('GET', '/api/runs/:id/browser', (req) => need(req.params.id).frames);
route('POST', '/api/runs/archive', (req) => {
  let changed = 0;
  for (const id of (req.body.ids as string[]) ?? []) {
    const r = runs.get(id);
    if (r && !ACTIVE.includes(r.snapshot.status)) {
      r.snapshot.meta.archived = req.body.archived !== false || undefined;
      publish(r);
      changed++;
    }
  }
  return { changed };
});
route('POST', '/api/runs/:id/message', (req) => {
  const r = need(req.params.id);
  const text = String(req.body.text ?? '');
  r.snapshot.meta.lastUserAt = Date.now();
  publish(r, [push(r, { role: 'user', text, ts: Date.now() })]);
  if (r.pendingReply) {
    r.pendingReply(text);
  } else if (!ACTIVE.includes(r.snapshot.status)) {
    void continueWith(r, (r.spec?.onMessage ?? defaultReply)(text), 'idle');
  }
  return { ...r.snapshot };
});
route('POST', '/api/runs/:id/permission', (req) => {
  const r = need(req.params.id);
  if (!r.pendingPermission) {
    throw new DemoHttpError(404, 'No pending permission');
  }
  r.pendingPermission(!!req.body.allow);
  return { ...r.snapshot };
});
route('POST', '/api/runs/:id/stop', (req) => {
  const r = need(req.params.id);
  r.stopped = true;
  r.pendingReply = undefined;
  r.pendingPermission = undefined;
  r.snapshot.status = 'stopped';
  r.snapshot.permission = undefined;
  r.snapshot.question = undefined;
  r.snapshot.activity = undefined;
  publish(r, [push(r, { role: 'system', text: 'Stopped by you.', ts: Date.now() })]);
  return { ok: true };
});
route('POST', '/api/runs/:id/restart', (req) => {
  const r = need(req.params.id);
  if (ACTIVE.includes(r.snapshot.status)) {
    throw new DemoHttpError(409, 'Stop the run before restarting it');
  }
  if (!r.spec?.script.length) {
    throw new DemoHttpError(400, 'Only runs started in this demo session can be restarted');
  }
  return startRun(r.spec);
});
route('DELETE', '/api/runs/:id', (req) => {
  runs.delete(req.params.id);
  emit('run', { id: req.params.id, deleted: true });
  return { ok: true };
});

function checkpoint(r: DemoRun, ts: number): number {
  if (r.snapshot.kind !== 'chat') {
    throw new DemoHttpError(400, 'Only chats have checkpoints');
  }
  const at = r.transcript.findIndex((m) => m.role === 'user' && m.ts === ts);
  if (at < 0) {
    throw new DemoHttpError(400, 'That message is no longer in the chat');
  }
  return at;
}

route('POST', '/api/runs/:id/restore', (req) => {
  const r = need(req.params.id);
  const at = checkpoint(r, Number(req.body.ts));
  if (ACTIVE.includes(r.snapshot.status)) {
    throw new DemoHttpError(400, 'Stop the chat before restoring a checkpoint');
  }
  r.transcript = r.transcript.slice(0, at);
  r.pendingReply = undefined;
  r.snapshot.status = 'idle';
  r.snapshot.updatedAt = Date.now();
  r.snapshot.messageCount = r.transcript.length;
  emit('run', { snapshot: { ...r.snapshot }, reset: true });
  return { snapshot: { ...r.snapshot }, transcript: r.transcript };
});

route('POST', '/api/runs/:id/fork', (req) => {
  const parent = need(req.params.id);
  const at = checkpoint(parent, Number(req.body.ts));
  const m = parent.snapshot.meta;
  const fork = makeRun('chat', `${parent.snapshot.title.replace(/ \(fork\)$/, '').slice(0, 73)} (fork)`, 'idle', {
    servers: m.servers,
    environment: m.environment,
    model: m.model,
    effort: m.effort,
    forkOf: parent.snapshot.id,
  });
  fork.transcript = parent.transcript.slice(0, at).map((msg) => ({ ...msg }));
  fork.spec = { kind: 'chat', title: fork.snapshot.title, script: [], onMessage: parent.spec?.onMessage };
  publish(fork);
  return { ...fork.snapshot };
});

route('POST', '/api/runs/:id/settings', (req) => {
  const r = need(req.params.id);
  const b = req.body as { model?: string; effort?: string; servers?: string[]; environment?: string };
  if (b.model !== undefined) {
    r.snapshot.meta.model = b.model;
  }
  if (b.effort !== undefined) {
    r.snapshot.meta.effort = b.effort || undefined;
  }
  if (Array.isArray(b.servers)) {
    r.snapshot.meta.servers = [...new Set(b.servers)];
  }
  if (b.environment !== undefined) {
    r.snapshot.meta.environment = ['dev', 'stg', 'prd', 'local'].includes(b.environment) ? b.environment : undefined;
  }
  publish(r);
  return { ...r.snapshot };
});
