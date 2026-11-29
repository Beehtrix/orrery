import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { all, one, run } from '../db.js';
import { secrets, settings } from '../settings.js';
import {
  ASSERTION_OPS,
  type Assertion,
  BROWSER_ACTIONS,
  type E2eEnvironment,
  type E2eRun,
  type E2eTest,
  type EnvVar,
  type Extraction,
  type KeyValue,
  type RunSummary,
  STEP_TYPES,
  type Step,
  type StepConfig,
  type TestSettings,
  type TestSummary,
  type WorkItemRef,
} from './types.js';

export class E2eError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_STEPS = 300;
const MAX_TEXT = 200_000;
const RUNS_KEPT_PER_TEST = 50;
const ID = /^[\w-]{1,64}$/;
const VAR_NAME = /^[A-Za-z_][\w-]{0,63}$/;

export const newId = (): string => randomUUID().replace(/-/g, '').slice(0, 16);

const text = (v: unknown, max = MAX_TEXT): string => (typeof v === 'string' ? v.slice(0, max) : v === undefined || v === null ? '' : String(v).slice(0, max));
const int = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.round(Number(v));

  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

function keyValues(v: unknown, max = 200): KeyValue[] {
  return (Array.isArray(v) ? v : [])
    .slice(0, max)
    .map((kv: Partial<KeyValue>) => ({ key: text(kv?.key, 500).trim(), value: text(kv?.value), enabled: kv?.enabled !== false }))
    .filter((kv) => kv.key || kv.value);
}

function assertions(v: unknown): Assertion[] {
  return (Array.isArray(v) ? v : []).slice(0, 100).map((a: Partial<Assertion>) => ({
    id: ID.test(String(a?.id ?? '')) ? String(a.id) : newId(),
    path: text(a?.path, 1000),
    op: ASSERTION_OPS.includes(a?.op as Assertion['op']) ? (a!.op as Assertion['op']) : 'eq',
    expected: a?.expected === undefined ? undefined : text(a.expected, 20_000),
    label: a?.label ? text(a.label, 300) : undefined,
  }));
}

function extractions(v: unknown): Extraction[] {
  return (Array.isArray(v) ? v : [])
    .slice(0, 100)
    .map((x: Partial<Extraction>) => ({
      id: ID.test(String(x?.id ?? '')) ? String(x.id) : newId(),
      name: text(x?.name, 64).trim(),
      path: text(x?.path, 1000),
      regex: x?.regex ? text(x.regex, 1000) : undefined,
    }))
    .filter((x) => x.name || x.path);
}

function config(type: Step['type'], c: Record<string, unknown>): StepConfig {
  switch (type) {
    case 'http': {
      const body = (c.body ?? {}) as Record<string, unknown>;
      const auth = (c.auth ?? {}) as Record<string, unknown>;

      return {
        method: /^[A-Z]{3,10}$/.test(String(c.method ?? '').toUpperCase()) ? String(c.method).toUpperCase() : 'GET',
        url: text(c.url, 8000),
        query: keyValues(c.query),
        headers: keyValues(c.headers),
        body: { mode: ['none', 'json', 'text', 'form'].includes(String(body.mode)) ? (body.mode as 'none') : 'none', text: text(body.text) },
        auth: {
          type: ['none', 'bearer', 'basic'].includes(String(auth.type)) ? (auth.type as 'none') : 'none',
          token: auth.token ? text(auth.token, 8000) : undefined,
          username: auth.username ? text(auth.username, 500) : undefined,
          password: auth.password ? text(auth.password, 500) : undefined,
        },
        followRedirects: c.followRedirects !== false,
      };
    }
    case 'browser':
      return {
        action: BROWSER_ACTIONS.includes(c.action as never) ? (c.action as 'navigate') : 'navigate',
        url: c.url ? text(c.url, 8000) : undefined,
        selector: c.selector ? text(c.selector, 2000) : undefined,
        value: c.value !== undefined ? text(c.value, 20_000) : undefined,
        key: c.key ? text(c.key, 100) : undefined,
        script: c.script ? text(c.script, 50_000) : undefined,
        state: ['visible', 'hidden', 'attached', 'detached'].includes(String(c.state)) ? (c.state as 'visible') : undefined,
        waitUntil: ['load', 'domcontentloaded', 'networkidle', 'commit'].includes(String(c.waitUntil)) ? (c.waitUntil as 'load') : undefined,
        fullPage: !!c.fullPage,
        doneUrl: c.doneUrl ? text(c.doneUrl, 2000) : undefined,
        doneSelector: c.doneSelector ? text(c.doneSelector, 2000) : undefined,
        keepSession: c.keepSession === false ? false : undefined,
        signIn: c.signIn === 'off' ? 'off' : undefined,
      };
    case 'mcp':
      return { server: text(c.server, 100), tool: text(c.tool, 200), args: text(c.args ?? '{}') };
    case 'rabbit-publish':
      return {
        connectionId: text(c.connectionId, 64),
        vhost: text(c.vhost ?? '/', 500),
        exchange: text(c.exchange, 500),
        routingKey: text(c.routingKey, 500),
        payload: text(c.payload),
        headers: text(c.headers ?? '{}', 20_000),
        contentType: text(c.contentType ?? 'application/json', 200),
      };
    case 'rabbit-expect':
      return { connectionId: text(c.connectionId, 64), vhost: text(c.vhost ?? '/', 500), queue: text(c.queue, 500), where: assertions(c.where) };
    case 'command':
      return { command: text(c.command, 50_000), cwd: c.cwd ? text(c.cwd, 1000) : undefined };
    case 'wait':
      return { seconds: Math.min(3600, Math.max(0, Number(c.seconds) || 0)) };
    case 'set':
      return { vars: keyValues(c.vars) };
    case 'manual':
      return { instructions: text(c.instructions, 20_000) };
  }
}

export function normalizeStep(s: Partial<Step>): Step {
  if (!STEP_TYPES.includes(s?.type as Step['type'])) {
    throw new E2eError(400, `Unknown step type "${String(s?.type)}"`);
  }
  const type = s.type as Step['type'];
  const retry =
    s.retry && Number(s.retry.attempts) > 1 ? { attempts: int(s.retry.attempts, 1, 100, 1), intervalSec: int(s.retry.intervalSec, 0, 600, 5) } : undefined;

  return {
    id: ID.test(String(s.id ?? '')) ? String(s.id) : newId(),
    type,
    title: text(s.title, 300).trim() || type,
    notes: s.notes ? text(s.notes, 5000) : undefined,
    disabled: !!s.disabled || undefined,
    config: config(type, (s.config ?? {}) as Record<string, unknown>),
    assertions: assertions(s.assertions),
    extract: extractions(s.extract),
    retry,
    timeoutSec: s.timeoutSec ? int(s.timeoutSec, 1, 3600, 30) : undefined,
    continueOnFail: !!s.continueOnFail || undefined,
    alwaysRun: !!s.alwaysRun || undefined,
  };
}

export const DEFAULT_SETTINGS: TestSettings = {
  browser: { headless: true, width: 1366, height: 860, ignoreHttpsErrors: false, channel: 'auto' },
  screenshots: 'browser-steps',
  stopOnFailure: true,
  defaultTimeoutSec: 30,
};

export function workItemRef(v: unknown): WorkItemRef | undefined {
  const w = v as Partial<WorkItemRef> | undefined;
  const id = Number(w?.id);

  return Number.isInteger(id) && id > 0
    ? {
        id,
        key: typeof w?.key === 'string' && w.key.trim() ? text(w.key, 50) : undefined,
        title: w?.title ? text(w.title, 500) : undefined,
        url: w?.url && /^https:\/\//.test(w.url) ? text(w.url, 2000) : undefined,
      }
    : undefined;
}

export function normalizeTest(input: Partial<E2eTest>, existing?: E2eTest): E2eTest {
  const steps = Array.isArray(input.steps) ? input.steps : (existing?.steps ?? []);
  if (steps.length > MAX_STEPS) {
    throw new E2eError(400, `A test has at most ${MAX_STEPS} steps`);
  }
  const s = (input.settings ?? existing?.settings ?? DEFAULT_SETTINGS) as Partial<TestSettings>;
  const b = (s.browser ?? {}) as Partial<TestSettings['browser']>;
  const normalized = steps.map(normalizeStep);
  const seen = new Set<string>();
  for (const step of normalized) {
    if (seen.has(step.id)) {
      step.id = newId();
    }
    seen.add(step.id);
  }
  const vars = keyValues(input.vars ?? existing?.vars);
  const bad = vars.find((v) => !VAR_NAME.test(v.key));
  if (bad) {
    throw new E2eError(400, `Variable name "${bad.key}" must start with a letter and use letters, digits, _ or -`);
  }
  const now = Date.now();

  return {
    id: existing?.id ?? newId(),
    name: text(input.name ?? existing?.name, 200).trim() || 'Untitled test',
    description: text(input.description ?? existing?.description, 20_000),
    tags: [...new Set((Array.isArray(input.tags) ? input.tags : (existing?.tags ?? [])).map((t) => text(t, 50).trim()).filter(Boolean))].slice(0, 20),
    workItem: 'workItem' in input ? workItemRef(input.workItem) : existing?.workItem,
    story: 'workItem' in input ? workItemRef(input.story) : existing?.story,
    vars,
    steps: normalized,
    settings: {
      browser: {
        headless: b.headless !== false,
        width: int(b.width, 320, 3840, 1366),
        height: int(b.height, 240, 2160, 860),
        ignoreHttpsErrors: !!b.ignoreHttpsErrors,
        channel: b.channel === 'chromium' || b.channel === 'msedge' ? b.channel : 'auto',
      },
      screenshots: s.screenshots === 'failures' ? 'failures' : 'browser-steps',
      stopOnFailure: s.stopOnFailure !== false,
      defaultTimeoutSec: int(s.defaultTimeoutSec, 1, 600, 30),
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

// ---------- tests ----------

export function getTest(id: string): E2eTest {
  const row = one<{ data: string }>('SELECT data FROM e2e_tests WHERE id = ?', id);
  if (!row) {
    throw new E2eError(404, 'Test not found');
  }

  return JSON.parse(row.data) as E2eTest;
}

export function saveTest(input: Partial<E2eTest>, id?: string): E2eTest {
  const existing = id ? getTest(id) : undefined;
  const test = normalizeTest(input, existing);
  run(
    'INSERT INTO e2e_tests(id, created_at, updated_at, work_item_id, data) VALUES(?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, work_item_id = excluded.work_item_id, data = excluded.data',
    test.id,
    test.createdAt,
    test.updatedAt,
    test.workItem?.id ?? null,
    JSON.stringify(test),
  );

  return test;
}

export function deleteTest(id: string): void {
  getTest(id);
  for (const r of all<{ id: string }>('SELECT id FROM e2e_runs WHERE test_id = ?', id)) {
    deleteRun(r.id);
  }
  run('DELETE FROM e2e_tests WHERE id = ?', id);
}

const counts = (r: E2eRun): { passed: number; failed: number; skipped: number; total: number } => ({
  passed: r.steps.filter((s) => s.status === 'passed').length,
  failed: r.steps.filter((s) => s.status === 'failed').length,
  skipped: r.steps.filter((s) => s.status === 'skipped').length,
  total: r.steps.length,
});

/** Tests of a work item: linked to it, or to one of its tasks when it is a story. */
export function listTests(workItemId?: number): TestSummary[] {
  const rows = workItemId
    ? all<{ data: string }>(
        "SELECT data FROM e2e_tests WHERE work_item_id = ? OR json_extract(data, '$.story.id') = ? ORDER BY updated_at DESC",
        workItemId,
        workItemId,
      )
    : all<{ data: string }>('SELECT data FROM e2e_tests ORDER BY updated_at DESC');
  const latest = new Map(
    all<{ test_id: string; data: string }>(
      'SELECT r.test_id, r.data FROM e2e_runs r JOIN (SELECT test_id, MAX(created_at) AS at FROM e2e_runs GROUP BY test_id) l ON l.test_id = r.test_id AND l.at = r.created_at',
    ).map((r) => [r.test_id, JSON.parse(r.data) as E2eRun]),
  );

  return rows.map((row) => {
    const t = JSON.parse(row.data) as E2eTest;
    const last = latest.get(t.id);

    return {
      id: t.id,
      name: t.name,
      description: t.description,
      tags: t.tags,
      workItem: t.workItem,
      story: t.story,
      stepCount: t.steps.length,
      stepTypes: [...new Set(t.steps.map((s) => s.type))],
      updatedAt: t.updatedAt,
      lastRun: last ? { id: last.id, status: last.status, envName: last.env.name, at: last.createdAt, ...counts(last) } : undefined,
    };
  });
}

// ---------- runs ----------

export function runDir(runId: string): string {
  if (!ID.test(runId)) {
    throw new E2eError(400, 'Invalid run id');
  }

  return path.join(paths.data, 'e2e', runId);
}

export function ensureRunDir(runId: string): string {
  const dir = runDir(runId);
  mkdirSync(dir, { recursive: true });

  return dir;
}

export function saveRun(r: E2eRun): void {
  run(
    'INSERT INTO e2e_runs(id, test_id, created_at, updated_at, status, data) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status, data = excluded.data',
    r.id,
    r.testId,
    r.createdAt,
    Date.now(),
    r.status,
    JSON.stringify(r),
  );
}

export function getRun(id: string): E2eRun {
  const row = one<{ data: string }>('SELECT data FROM e2e_runs WHERE id = ?', id);
  if (!row) {
    throw new E2eError(404, 'Run not found');
  }

  return JSON.parse(row.data) as E2eRun;
}

export function summarize(r: E2eRun): RunSummary {
  return {
    id: r.id,
    testId: r.testId,
    testName: r.testName,
    envName: r.env.name,
    status: r.status,
    trigger: r.trigger,
    workItem: r.workItem,
    story: r.story,
    createdAt: r.createdAt,
    endedAt: r.endedAt,
    ...counts(r),
  };
}

export function listRuns(filter: { testId?: string; workItemId?: number; limit?: number }): RunSummary[] {
  const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
  const rows = filter.testId
    ? all<{ data: string }>('SELECT data FROM e2e_runs WHERE test_id = ? ORDER BY created_at DESC LIMIT ?', filter.testId, limit)
    : all<{ data: string }>('SELECT data FROM e2e_runs ORDER BY created_at DESC LIMIT ?', filter.workItemId ? 2000 : limit);
  const runs = rows.map((r) => JSON.parse(r.data) as E2eRun);

  return (filter.workItemId ? runs.filter((r) => r.workItem?.id === filter.workItemId || r.story?.id === filter.workItemId).slice(0, limit) : runs).map(
    summarize,
  );
}

export function deleteRun(id: string): void {
  run('DELETE FROM e2e_runs WHERE id = ?', id);
  rmSync(runDir(id), { recursive: true, force: true });
}

/** Keeps the latest runs of a test; older ones and their screenshots go. */
export function pruneRuns(testId: string, keep = RUNS_KEPT_PER_TEST): void {
  const old = all<{ id: string }>(
    "SELECT id FROM e2e_runs WHERE test_id = ? AND status NOT IN ('running', 'waiting') ORDER BY created_at DESC LIMIT -1 OFFSET ?",
    testId,
    keep,
  );
  old.forEach((r) => deleteRun(r.id));
}

/** Runs a restart left behind are closed as errors. */
export function closeInterrupted(): void {
  for (const row of all<{ data: string }>("SELECT data FROM e2e_runs WHERE status IN ('running', 'waiting')")) {
    const r = JSON.parse(row.data) as E2eRun;
    r.status = 'error';
    r.error = 'Interrupted: Orrery restarted during the run.';
    r.endedAt = Date.now();
    r.steps.forEach((s) => {
      if (s.status === 'running' || s.status === 'waiting' || s.status === 'pending') {
        s.status = 'skipped';
      }
    });
    saveRun(r);
  }
}

// ---------- environments ----------

const ENV_KEY = 'e2e.environments';
const secretKey = (envId: string, key: string): string => `e2e.env.${envId}.${key}`;

const DEFAULT_ENVIRONMENTS: E2eEnvironment[] = [
  { id: 'local', name: 'Local', description: 'Services running on this machine.', vars: [{ key: 'baseUrl', value: 'http://localhost:5000', secret: false }] },
  { id: 'dev', name: 'Dev', description: 'DEV environment.', vars: [{ key: 'baseUrl', value: '', secret: false }] },
  { id: 'staging', name: 'Staging', description: 'Staging environment.', vars: [{ key: 'baseUrl', value: '', secret: false }] },
];

export function listEnvironments(): (E2eEnvironment & { vars: (EnvVar & { secretSet?: boolean })[]; signIn?: SavedSignInInfo })[] {
  return settings.get<E2eEnvironment[]>(ENV_KEY, DEFAULT_ENVIRONMENTS).map((e) => ({
    ...e,
    vars: e.vars.map((v) => (v.secret ? { ...v, value: '', secretSet: secrets.has(secretKey(e.id, v.key)) } : v)),
    signIn: savedSignInInfo(e.id),
  }));
}

export function getEnvironment(id: string): E2eEnvironment {
  const env = settings.get<E2eEnvironment[]>(ENV_KEY, DEFAULT_ENVIRONMENTS).find((e) => e.id === id);
  if (!env) {
    throw new E2eError(404, 'Environment not found');
  }

  return env;
}

/** Saves the list; secret values are never part of it (they go through setEnvironmentSecret). */
export function saveEnvironments(input: unknown): ReturnType<typeof listEnvironments> {
  if (!Array.isArray(input) || input.length > 50) {
    throw new E2eError(400, 'environments must be a list of at most 50');
  }
  const previous = settings.get<E2eEnvironment[]>(ENV_KEY, DEFAULT_ENVIRONMENTS);
  const envs: E2eEnvironment[] = input.map((e: Partial<E2eEnvironment>) => {
    const name = text(e?.name, 100).trim();
    if (!name) {
      throw new E2eError(400, 'Every environment needs a name');
    }
    const vars = (Array.isArray(e.vars) ? e.vars : []).slice(0, 300).map((v: Partial<EnvVar>) => ({
      key: text(v?.key, 64).trim(),
      value: v?.secret ? '' : text(v?.value, 20_000),
      secret: !!v?.secret,
    }));
    const bad = vars.find((v) => v.key && !VAR_NAME.test(v.key));
    if (bad) {
      throw new E2eError(400, `Variable name "${bad.key}" must start with a letter and use letters, digits, _ or -`);
    }

    return { id: ID.test(String(e.id ?? '')) ? String(e.id) : newId(), name, description: text(e.description, 2000), vars: vars.filter((v) => v.key) };
  });
  // Secrets of removed environments or variables (or variables no longer secret) are dropped.
  for (const env of previous) {
    if (!envs.some((e) => e.id === env.id)) {
      clearSignIn(env.id);
    }
    for (const v of env.vars.filter((x) => x.secret)) {
      const still = envs.find((e) => e.id === env.id)?.vars.find((x) => x.key === v.key && x.secret);
      if (!still) {
        secrets.set(secretKey(env.id, v.key), undefined);
      }
    }
  }
  settings.set(ENV_KEY, envs);

  return listEnvironments();
}

export function setEnvironmentSecret(envId: string, key: string, value: string): void {
  const env = getEnvironment(envId);
  if (!env.vars.some((v) => v.key === key && v.secret)) {
    throw new E2eError(400, `"${key}" is not a secret variable of ${env.name}`);
  }
  secrets.set(secretKey(envId, key), value ? text(value, 20_000) : undefined);
}

/** Variables of an environment with the secret values decrypted, and the list of those values for masking. */
export function environmentValues(envId: string): { env: E2eEnvironment; vars: Record<string, string>; secretValues: string[] } {
  const env = getEnvironment(envId);
  const vars: Record<string, string> = {};
  const secretValues: string[] = [];
  for (const v of env.vars) {
    if (v.secret) {
      const value = secrets.get(secretKey(envId, v.key)) ?? '';
      vars[v.key] = value;
      if (value) {
        secretValues.push(value);
      }
    } else {
      vars[v.key] = v.value;
    }
  }

  return { env, vars, secretValues };
}

// ---------- saved browser sign-ins ----------

/** Playwright storage state: cookies and local storage per origin. */
export interface BrowserStorageState {
  cookies: {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

export interface SavedSignInInfo {
  savedAt: number;
  sites: string[];
}

// Session cookies and tokens: kept encrypted with the other secrets, never sent to the browser UI.
const signInKey = (envId: string): string => `e2e.signin.${envId}`;

export function loadSignIn(envId: string): BrowserStorageState | undefined {
  const raw = secrets.get(signInKey(envId));
  if (!raw) {
    return undefined;
  }
  try {
    return (JSON.parse(raw) as { state: BrowserStorageState }).state;
  } catch {
    return undefined;
  }
}

export function saveSignIn(envId: string, state: BrowserStorageState): void {
  secrets.set(signInKey(envId), JSON.stringify({ savedAt: Date.now(), state }));
}

export function clearSignIn(envId: string): void {
  secrets.set(signInKey(envId), undefined);
}

export function savedSignInInfo(envId: string): SavedSignInInfo | undefined {
  const raw = secrets.get(signInKey(envId));
  if (!raw) {
    return undefined;
  }
  try {
    const { savedAt, state } = JSON.parse(raw) as { savedAt: number; state: BrowserStorageState };
    const sites = new Set([...state.cookies.map((c) => c.domain.replace(/^\./, '')), ...state.origins.map((o) => new URL(o.origin).host)]);

    return { savedAt, sites: [...sites].sort() };
  } catch {
    return undefined;
  }
}
