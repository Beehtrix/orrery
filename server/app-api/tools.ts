import { z } from 'zod';
import { run as dbRun } from '../db.js';
import { clip, errorMessage, mask } from '../util.js';
import { apiRoutes, callApi, findRoute } from './catalog.js';
import { FEATURES, HINTS, PAGE_SECTIONS, featureOf, kindOf, routeKey } from './features.js';

export interface AppAction {
  method: string;
  path: string;
  /** What the endpoint does, for the approval prompt. */
  summary: string;
  destructive: boolean;
}

/** What the app tools need from the chat run that calls them. */
export interface AppToolHost {
  /** Resolves true when the user (or the permission level) allows a call that changes data. */
  confirm(action: AppAction): Promise<boolean>;
  /** Shows an app page to the user. */
  open(path: string): void;
}

export interface AppToolResult {
  text: string;
  isError?: boolean;
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export const APP_TOOLS = {
  app_features: {
    description:
      'Lists every feature of the Orrery app (work items, flows, E2E tests, deployments, monitoring, automations, RabbitMQ, MCP servers, settings...) with its pages. Call it to find what the app can do, then app_endpoints for the details.',
    shape: {},
  },
  app_endpoints: {
    description:
      'Lists the HTTP endpoints of one app feature (method, path, read or write, body and query hints) and its pages. Use the feature id from app_features.',
    shape: { feature: z.string().describe('Feature id, e.g. e2e, flows, workitems') },
  },
  app_call: {
    description:
      'Calls an endpoint of the Orrery app exactly as its UI does: reads data, starts runs, tests, flows and deployments, or changes configuration. Reads run at once; calls that change something wait for the user to approve them. Returns the HTTP status and the JSON body.',
    shape: {
      method: z.enum(METHODS),
      path: z.string().describe('Concrete path with ids filled in, e.g. /api/e2e/tests/abc123/run'),
      query: z.record(z.string(), z.string()).optional().describe('Query string parameters'),
      body: z.unknown().optional().describe('JSON body'),
    },
  },
  app_open_page: {
    description:
      'Opens a page of the app for the user, e.g. /e2e/tests/<id>, /flows/<id>, /deployments/<id>, /runs/<id>, /settings/repositories. Use it when the user asks to be taken somewhere; otherwise link pages in your answer as Markdown links to #/<path>.',
    shape: { path: z.string().describe('App path starting with /, e.g. /e2e/runs/abc123') },
  },
};

export type AppToolName = keyof typeof APP_TOOLS;

export const isAppTool = (name: string): name is AppToolName => name in APP_TOOLS;

function listFeatures(): string {
  const counts = new Map<string, number>();
  for (const r of apiRoutes()) {
    const id = featureOf(r.url)?.id ?? 'app';
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  return [
    'Features of the Orrery app. Get the endpoints of one with app_endpoints, call them with app_call, show pages with app_open_page or as Markdown links to #/<page>.',
    '',
    ...FEATURES.map((f) => `- ${f.id}: ${f.title}. ${f.summary}${f.pages.length ? ` Pages: ${f.pages.join(', ')}.` : ''} (${counts.get(f.id) ?? 0} endpoints)`),
  ].join('\n');
}

function listEndpoints(featureId: string): AppToolResult {
  const feature = FEATURES.find((f) => f.id === featureId.trim().toLowerCase());
  if (!feature) {
    return { text: `Unknown feature "${featureId}". Features: ${FEATURES.map((f) => f.id).join(', ')}.`, isError: true };
  }
  const endpoints = apiRoutes()
    .filter((r) => (featureOf(r.url)?.id ?? 'app') === feature.id)
    .sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method))
    .map((r) => `- ${routeKey(r)} [${kindOf(r)}]${HINTS[routeKey(r)] ? ` ${HINTS[routeKey(r)]}` : ''}`);

  return {
    text: [
      `${feature.title}: ${feature.summary}`,
      ...(feature.pages.length ? [`Pages: ${feature.pages.join(', ')}`] : []),
      ...(feature.notes ? [feature.notes] : []),
      '',
      'Endpoints ([read] runs at once, [write] and [delete] wait for the user to approve, [blocked] is not available to the chat):',
      ...endpoints,
    ].join('\n'),
  };
}

function audit(runId: string, tool: string, args: unknown, ok: boolean, started: number, error?: string): void {
  dbRun(
    'INSERT INTO tool_calls(ts, server, tool, source, args, ok, duration_ms, error) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    started,
    'app',
    tool,
    `run:${runId}`,
    clip(mask(JSON.stringify(args ?? {})), 4000),
    ok ? 1 : 0,
    Date.now() - started,
    error ? clip(mask(error), 2000) : null,
  );
}

async function call(
  runId: string,
  host: AppToolHost,
  args: { method: string; path: string; query?: Record<string, string>; body?: unknown },
): Promise<AppToolResult> {
  const method = String(args.method ?? '').toUpperCase();
  const path = String(args.path ?? '').trim();
  if (!path.startsWith('/api/')) {
    return { text: 'path must be an app API path starting with /api/ (see app_endpoints).', isError: true };
  }
  const route = findRoute(method, path);
  if (!route) {
    return { text: `No endpoint ${method} ${path}. Use app_endpoints to see the available ones.`, isError: true };
  }
  const kind = kindOf(route);
  if (kind === 'blocked') {
    return { text: `${routeKey(route)} is not available to the chat.`, isError: true };
  }
  if (kind !== 'read') {
    const summary = HINTS[routeKey(route)]?.split('. ')[0] ?? featureOf(route.url)?.title ?? 'App action';
    if (!(await host.confirm({ method, path, summary, destructive: kind === 'delete' }))) {
      return { text: `The user did not approve ${method} ${path}; nothing was changed.`, isError: true };
    }
  }
  const started = Date.now();
  try {
    const res = await callApi(method, path, args.query, args.body);
    const ok = res.status < 400;
    audit(runId, routeKey(route), { path, query: args.query, body: args.body }, ok, started, ok ? undefined : res.text);

    return { text: `HTTP ${res.status}\n${res.text}`, isError: !ok };
  } catch (e) {
    audit(runId, routeKey(route), { path, query: args.query, body: args.body }, false, started, errorMessage(e));

    return { text: errorMessage(e), isError: true };
  }
}

function openPage(host: AppToolHost, raw: string): AppToolResult {
  const path = String(raw ?? '')
    .trim()
    .replace(/^#/, '');
  const section = path.split(/[/?]/)[1];
  if (!path.startsWith('/') || path.length > 500 || /\s/.test(path) || !PAGE_SECTIONS.includes(section)) {
    return { text: `Not an app page. Pages start with one of: ${PAGE_SECTIONS.map((s) => `/${s}`).join(', ')}.`, isError: true };
  }
  host.open(path);

  return { text: `Opened ${path} for the user. Link it as [title](#${path}).` };
}

/** Runs an app tool for a chat run; shared by the MCP bridge and the OpenAI-compatible engine. */
export async function runAppTool(name: AppToolName, args: Record<string, unknown>, runId: string, host: AppToolHost): Promise<AppToolResult> {
  switch (name) {
    case 'app_features':
      return { text: listFeatures() };
    case 'app_endpoints':
      return listEndpoints(String(args.feature ?? ''));
    case 'app_call':
      return call(runId, host, args as { method: string; path: string; query?: Record<string, string>; body?: unknown });
    case 'app_open_page':
      return openPage(host, String(args.path ?? ''));
  }
}

/** JSON schemas of the app tools, for engines that take function definitions. */
export function appToolSchemas(): { name: AppToolName; description: string; parameters: Record<string, unknown> }[] {
  return (Object.keys(APP_TOOLS) as AppToolName[]).map((name) => ({
    name,
    description: APP_TOOLS[name].description,
    parameters: z.toJSONSchema(z.object(APP_TOOLS[name].shape)) as Record<string, unknown>,
  }));
}
