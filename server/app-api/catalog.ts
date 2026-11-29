import type { FastifyInstance, HTTPMethods } from 'fastify';
import { inProcessHeaders } from '../auth.js';
import { clip } from '../util.js';

export interface ApiRoute {
  method: string;
  url: string;
}

export interface ApiResult {
  status: number;
  contentType: string;
  text: string;
}

const MAX_RESULT_CHARS = 60_000;

const routes: ApiRoute[] = [];
let instance: FastifyInstance | undefined;

/** Records every /api route as it is registered, so new features are callable from the chat without extra wiring. */
export function installAppApi(app: FastifyInstance): void {
  instance = app;
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) {
      if (r.url.startsWith('/api/') && method !== 'HEAD' && method !== 'OPTIONS' && !routes.some((x) => x.method === method && x.url === r.url)) {
        routes.push({ method, url: r.url });
      }
    }
  });
}

export function apiRoutes(): ApiRoute[] {
  return routes;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matches(url: string, path: string): boolean {
  const re = url
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : escapeRe(seg)))
    .join('/');

  return new RegExp(`^${re}$`).test(path);
}

const paramCount = (url: string): number => url.split('/').filter((s) => s.startsWith(':')).length;

/** The route serving a concrete path; literal segments win over parameters (`/api/deploy/inspect` over `/api/deploy/:id`). */
export function findRoute(method: string, path: string): ApiRoute | undefined {
  const bare = path.split('?')[0];

  return routes.filter((r) => r.method === method.toUpperCase() && matches(r.url, bare)).sort((a, b) => paramCount(a.url) - paramCount(b.url))[0];
}

/** Calls the app's own API in-process, with the same validation and side effects as a click in the UI. */
export async function callApi(method: string, path: string, query?: Record<string, string>, body?: unknown): Promise<ApiResult> {
  if (!instance) {
    throw new Error('The app API is not ready yet');
  }
  const res = await instance.inject({
    method: method.toUpperCase() as HTTPMethods,
    url: path,
    query,
    payload: body === undefined ? undefined : (body as Record<string, unknown>),
    headers: inProcessHeaders(),
  });
  const contentType = String(res.headers['content-type'] ?? '');
  const textual = !contentType || /json|text|xml|markdown|csv/i.test(contentType);
  const text = textual ? res.body : `[${contentType}, ${res.rawPayload.length} bytes: open it in the app instead]`;

  return {
    status: res.statusCode,
    contentType,
    text: text.length > MAX_RESULT_CHARS ? `${clip(text, MAX_RESULT_CHARS)}\n[truncated: ${text.length} characters, narrow the query]` : text,
  };
}
