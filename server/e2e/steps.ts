import { spawn } from 'node:child_process';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { upstream } from '../mcp/upstream.js';
import { rabbitmq, tapKey } from '../rabbitmq/service.js';
import type { MessageEntry } from '../rabbitmq/types.js';
import { coerce, evaluate, render } from './template.js';
import type { CommandConfig, HttpConfig, McpConfig, RabbitExpectConfig, RabbitPublishConfig, SetConfig } from './types.js';

export interface StepOutcome {
  input?: unknown;
  output: unknown;
  logs?: string[];
  /** Images returned by the step (MCP tools), saved as artifacts. */
  images?: { mimeType: string; data: string; caption?: string }[];
  /** The step failed whatever the assertions say (tool error, non-zero exit...). */
  error?: string;
}

type Vars = Record<string, unknown>;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;

  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]);
}

function parseBody(text: string, contentType: string): unknown {
  if (/json/i.test(contentType) || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return text;
}

// ---------- HTTP ----------

export async function runHttp(c: HttpConfig, vars: Vars, signal: AbortSignal, timeoutMs: number): Promise<StepOutcome> {
  const rawUrl = render(c.url, vars).trim();
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`"${rawUrl}" is not an absolute URL; start it with http:// or https:// (or {{baseUrl}})`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only http and https URLs are supported');
  }
  for (const q of c.query.filter((x) => x.enabled !== false && x.key)) {
    url.searchParams.append(render(q.key, vars), render(q.value, vars));
  }
  const headers: Record<string, string> = {};
  for (const h of c.headers.filter((x) => x.enabled !== false && x.key)) {
    headers[render(h.key, vars)] = render(h.value, vars);
  }
  const has = (name: string): boolean => Object.keys(headers).some((k) => k.toLowerCase() === name);
  if (c.auth.type === 'bearer' && !has('authorization')) {
    headers.Authorization = `Bearer ${render(c.auth.token, vars)}`;
  } else if (c.auth.type === 'basic' && !has('authorization')) {
    headers.Authorization = `Basic ${Buffer.from(`${render(c.auth.username, vars)}:${render(c.auth.password, vars)}`).toString('base64')}`;
  }
  let body: string | undefined;
  if (c.body.mode !== 'none' && !['GET', 'HEAD'].includes(c.method)) {
    body = render(c.body.text, vars);
    if (c.body.mode === 'json') {
      try {
        JSON.parse(body);
      } catch (e) {
        throw new Error(`The JSON body is not valid once the variables are filled in: ${(e as Error).message}`);
      }
      if (!has('content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    } else if (c.body.mode === 'form') {
      const form = new URLSearchParams();
      body
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .forEach((l) => {
          const i = l.indexOf('=');
          form.append(i < 0 ? l.trim() : l.slice(0, i).trim(), i < 0 ? '' : l.slice(i + 1));
        });
      body = form.toString();
      if (!has('content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    } else if (!has('content-type')) {
      headers['Content-Type'] = 'text/plain';
    }
  }
  const input = { method: c.method, url: url.toString(), headers, body: body === undefined ? undefined : parseBody(body, headers['Content-Type'] ?? '') };
  const started = Date.now();
  const res = await fetch(url, {
    method: c.method,
    headers,
    body,
    redirect: c.followRedirects ? 'follow' : 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  }).catch((e: Error) => {
    const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
    throw new Error(
      e.name === 'TimeoutError'
        ? `No response within ${Math.round(timeoutMs / 1000)}s`
        : `${c.method} ${url.host} failed: ${cause?.code ?? ''} ${cause?.message ?? e.message}`.replace(/\s+/g, ' ').trim(),
    );
  });
  const text = await res.text();
  const resHeaders = Object.fromEntries(res.headers.entries());

  return {
    input,
    output: {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      url: res.url || url.toString(),
      headers: resHeaders,
      body: parseBody(text, resHeaders['content-type'] ?? ''),
      size: Buffer.byteLength(text),
      durationMs: Date.now() - started,
    },
  };
}

// ---------- MCP ----------

/** SQL tools answer `{ columns, rows: [[...]] }`; `records` adds the rows as objects, so checks read `json.records[0].status`. */
export function withRecords(json: unknown): unknown {
  const t = json as { columns?: unknown; rows?: unknown };
  if (!t || typeof t !== 'object' || !Array.isArray(t.columns) || !Array.isArray(t.rows) || !t.rows.every(Array.isArray)) {
    return json;
  }
  const columns = t.columns.map((c) => (typeof c === 'string' ? c : String((c as { name?: unknown })?.name ?? c)));

  return { ...t, records: (t.rows as unknown[][]).map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))) };
}

export async function runMcp(c: McpConfig, vars: Vars, source: string, timeoutMs: number): Promise<StepOutcome> {
  if (!c.server || !c.tool) {
    throw new Error('Pick an MCP server and a tool');
  }
  if (!upstream.config(c.server)) {
    throw new Error(`MCP server "${c.server}" is not configured`);
  }
  const argsText = render(c.args || '{}', vars);
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(argsText || '{}') as Record<string, unknown>;
  } catch (e) {
    throw new Error(`The tool arguments are not valid JSON once the variables are filled in: ${(e as Error).message}`);
  }
  const started = Date.now();
  const result = (await withTimeout(upstream.callTool(c.server, c.tool, args, source), timeoutMs, `${c.server}.${c.tool}`)) as CallToolResult;
  const content = result.content ?? [];
  const text = content
    .filter((x): x is { type: 'text'; text: string } => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  const images = content
    .filter((x): x is { type: 'image'; data: string; mimeType: string } => x.type === 'image')
    .map((x) => ({ mimeType: x.mimeType, data: x.data, caption: `${c.tool} image` }));
  const json = withRecords(parseBody(text, ''));

  return {
    input: { server: c.server, tool: c.tool, args },
    // The raw text only when it is not JSON: the parsed value says the same and is what checks read.
    output: {
      isError: !!result.isError,
      text: typeof json === 'string' ? text : undefined,
      json,
      structured: result.structuredContent,
      durationMs: Date.now() - started,
    },
    images,
    error: result.isError ? `The tool returned an error: ${text.slice(0, 1000)}` : undefined,
  };
}

// ---------- RabbitMQ ----------

export async function ensureRabbit(connectionId: string, signal: AbortSignal): Promise<void> {
  if (!connectionId) {
    throw new Error('Pick a RabbitMQ connection');
  }
  let view = rabbitmq.get(connectionId);
  if (view.state === 'running') {
    return;
  }
  if (view.state !== 'starting') {
    view = rabbitmq.start(connectionId);
  }
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    view = rabbitmq.get(connectionId);
    if (view.state === 'running') {
      return;
    }
    if (view.state === 'failed' || view.state === 'stopped') {
      throw new Error(`RabbitMQ connection ${view.name} could not start: ${view.error ?? view.state}`);
    }
    await sleep(500, signal);
  }
  throw new Error(`RabbitMQ connection ${view.name} did not start within 2 minutes`);
}

export async function runRabbitPublish(c: RabbitPublishConfig, vars: Vars, signal: AbortSignal): Promise<StepOutcome> {
  await ensureRabbit(c.connectionId, signal);
  const payload = render(c.payload, vars);
  let headers: Record<string, unknown>;
  try {
    headers = JSON.parse(render(c.headers || '{}', vars) || '{}') as Record<string, unknown>;
  } catch (e) {
    throw new Error(`The headers are not valid JSON once the variables are filled in: ${(e as Error).message}`);
  }
  const properties = { content_type: c.contentType || 'application/json', delivery_mode: 2, headers };
  const input = {
    vhost: render(c.vhost, vars),
    exchange: render(c.exchange, vars),
    routingKey: render(c.routingKey, vars),
    properties,
    payload: parseBody(payload, c.contentType),
  };
  const res = await rabbitmq.publish(c.connectionId, input.vhost, input.exchange, input.routingKey, payload, properties);

  return {
    input,
    output: res,
    error: res.routed ? undefined : `The message was not routed to any queue (exchange "${input.exchange || '(default)'}", routing key "${input.routingKey}")`,
  };
}

export interface TapWatch {
  key: string;
  baseline: number;
  /** Started by the run, so the run stops it again. */
  startedByRun: boolean;
}

/** Starts listening on a queue before the steps run, so messages caused by earlier steps are seen. */
export async function watchQueue(c: { connectionId: string; vhost: string; queue: string }, signal: AbortSignal): Promise<TapWatch> {
  await ensureRabbit(c.connectionId, signal);
  const key = tapKey(c.connectionId, c.vhost, c.queue);
  const active = rabbitmq.activeTaps(c.connectionId).some((t) => t.vhost === c.vhost && t.queue === c.queue && t.status === 'listening');
  if (!active) {
    await rabbitmq.startTap(c.connectionId, c.vhost, c.queue);
  }
  const snap = rabbitmq.snapshot(c.connectionId, c.vhost, c.queue);
  if (snap.status === 'error' && !snap.messages.length) {
    throw new Error(`Cannot listen on ${c.queue}: ${snap.text}`);
  }

  return { key, baseline: snap.messages.at(-1)?.id ?? 0, startedByRun: !active };
}

function messageView(m: MessageEntry): Record<string, unknown> {
  return {
    id: m.id,
    receivedAt: new Date(m.timestamp).toISOString(),
    exchange: m.exchange,
    routingKey: m.routingKey,
    redelivered: m.redelivered,
    headers: m.headers,
    properties: m.properties,
    body: m.format === 'json' ? parseBody(m.payload, 'json') : m.payload,
    size: m.size,
  };
}

export async function runRabbitExpect(
  c: RabbitExpectConfig,
  vars: Vars,
  watch: TapWatch,
  used: Set<string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<StepOutcome> {
  const vhost = render(c.vhost, vars);
  const queue = render(c.queue, vars);
  const input = { connection: rabbitmq.get(c.connectionId).name, vhost, queue, where: c.where.map((w) => ({ path: w.path, op: w.op, expected: w.expected })) };
  const until = Date.now() + timeoutMs;
  let scanned = 0;
  for (;;) {
    const snap = rabbitmq.snapshot(c.connectionId, vhost, queue);
    const fresh = snap.messages.filter((m) => m.id > watch.baseline && !used.has(`${watch.key}#${m.id}`));
    scanned = fresh.length;
    for (const m of fresh) {
      const view = messageView(m);
      if (c.where.every((w) => evaluate(w, view, vars).passed)) {
        used.add(`${watch.key}#${m.id}`);

        return { input, output: { message: view, scanned } };
      }
    }
    if (Date.now() >= until) {
      return {
        input,
        output: { message: undefined, scanned, recent: fresh.slice(-5).map(messageView) },
        error: `No matching message on ${queue} within ${Math.round(timeoutMs / 1000)}s (${scanned} new message(s) checked)`,
      };
    }
    await sleep(500, signal);
  }
}

// ---------- shell ----------

export function runCommand(c: CommandConfig, vars: Vars, signal: AbortSignal, timeoutMs: number, assertsExitCode: boolean): Promise<StepOutcome> {
  const command = render(c.command, vars);
  if (!command.trim()) {
    throw new Error('The command is empty');
  }
  const cwd = c.cwd ? render(c.cwd, vars) : undefined;
  const [file, args] = process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]] : ['bash', ['-lc', command]];

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(file, args, { cwd, env: process.env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let killed = '';
    const kill = (why: string): void => {
      killed = why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => kill(`Timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
    const onAbort = (): void => kill('Cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => (stdout = (stdout + d.toString()).slice(-1_000_000)));
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-1_000_000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new Error(`Could not start the command: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const exitCode = code ?? -1;
      const json = parseBody(stdout, '');
      resolve({
        input: { command, cwd },
        output: { exitCode, stdout, stderr, json: typeof json === 'string' ? undefined : json, durationMs: Date.now() - started },
        error: killed || (exitCode !== 0 && !assertsExitCode ? `The command exited with code ${exitCode}` : undefined),
      });
    });
  });
}

// ---------- variables ----------

export function runSet(c: SetConfig, vars: Vars): StepOutcome {
  const set: Record<string, unknown> = {};
  for (const kv of c.vars.filter((x) => x.key && x.enabled !== false)) {
    set[kv.key] = coerce(render(kv.value, { ...vars, ...set }));
  }
  Object.assign(vars, set);

  return { input: c.vars.map((kv) => ({ [kv.key]: kv.value })), output: set };
}
