export interface DemoRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export type DemoHandler = (req: DemoRequest) => unknown;

export class DemoHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Route {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  /** Static segments win over parameters, so `/api/runs/tree` beats `/api/runs/:id` whatever the registration order. */
  specificity: number;
  handler: DemoHandler;
}

const routes: Route[] = [];

/** Registers a simulated endpoint. Patterns use `:name` for a path segment and a trailing `*` for the rest of the path. */
export function route(method: string, pattern: string, handler: DemoHandler): void {
  const keys: string[] = [];
  const segments = pattern.split('/');
  const source = segments
    .map((s) => {
      if (s === '*') {
        keys.push('rest');
        return '(.*)';
      }
      if (s.startsWith(':')) {
        keys.push(s.slice(1));
        return '([^/]+)';
      }
      return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  routes.push({
    method: method.toUpperCase(),
    pattern,
    regex: new RegExp(`^${source}$`),
    keys,
    specificity: segments.filter((s) => s && !s.startsWith(':') && s !== '*').length * 10 - (pattern.endsWith('*') ? 5 : 0),
    handler,
  });
}

export function match(method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
  let best: { route: Route; params: Record<string, string> } | undefined;
  for (const r of routes) {
    if (r.method !== method.toUpperCase()) {
      continue;
    }
    const m = r.regex.exec(path);
    if (!m || (best && best.route.specificity >= r.specificity)) {
      continue;
    }
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    best = { route: r, params };
  }
  return best;
}

/** Answers a request the way the server would; unknown reads fail, unknown writes succeed without effect. */
export async function dispatch(method: string, url: string, body?: unknown): Promise<unknown> {
  const parsed = new URL(url, 'http://demo.local');
  const found = match(method, parsed.pathname);
  if (!found) {
    if (method.toUpperCase() === 'GET') {
      throw new DemoHttpError(404, 'Not available in demo mode');
    }
    return { ok: true };
  }
  return found.route.handler({ method: method.toUpperCase(), path: parsed.pathname, query: parsed.searchParams, params: found.params, body: body ?? {} });
}

export function registeredRoutes(): { method: string; pattern: string }[] {
  return routes.map((r) => ({ method: r.method, pattern: r.pattern }));
}
