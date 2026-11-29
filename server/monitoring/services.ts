import { compareVersions } from '../deploy/ado.js';
import { upstream } from '../mcp/upstream.js';
import { settings } from '../settings.js';
import { datadogAppUrl, logsUrl } from './datadog.js';
import { monitoring, parseTsv } from './service.js';

export interface ServicesConfig {
  services: string[];
  envs: string[];
}

export const RANGES = { '1h': 3600_000, '6h': 6 * 3600_000, '1d': 86_400_000, '7d': 7 * 86_400_000 } as const;
export type Range = keyof typeof RANGES;

const CONFIG_KEY = 'monitoring.servicesView';
const POINTS = 60;
const HISTORY_DAYS = 14;
const HISTORY_INTERVAL_MS = 2 * 3600_000;
/** Containers that stopped reporting longer ago than this no longer count as running. */
const NOW_WINDOW = 'now-5m';
const CACHE_MS = 2 * 60_000;
const CONCURRENCY = 4;
const NAME = /^[\w.-]{1,100}$/;

export interface Series {
  start: number;
  intervalMs: number;
  values: (number | null)[];
}

export interface VersionSeen {
  tag: string;
  firstSeen: number;
  lastSeen: number;
}

export interface EnvHealth {
  env: string;
  /** Image tags the containers run now, highest first (several during a rollout). */
  current: { tag: string; pods: number }[];
  /** Image tags seen in the history window, newest first. */
  versions: VersionSeen[];
  restarts?: number;
  /** Cores. */
  cpu?: Series;
  cpuRequest?: number;
  cpuLimit?: number;
  /** Bytes. */
  memory?: Series;
  memoryRequest?: number;
  memoryLimit?: number;
  errors: number;
  warnings: number;
  logsUrl: string;
}

export interface ServiceHealth {
  service: string;
  envs: EnvHealth[];
  error?: string;
}

export interface ServicesView {
  range: Range;
  from: number;
  to: number;
  historyFrom: number;
  fetchedAt: number;
  items: ServiceHealth[];
  logsError?: string;
}

interface TimeseriesRow {
  values: string;
  start_time: string;
  interval_ms: number;
  scope: string;
}

interface ScalarRow {
  groups: Record<string, string>;
  values: Record<string, number | null>;
}

/** JSON rows of a get_datadog_metric result, which may come wrapped in a render envelope. */
export function datadogRows<T>(text: string): T[] {
  let body = text;
  if (text.trimStart().startsWith('{')) {
    try {
      const envelope = JSON.parse(text) as { content_text?: unknown };
      if (typeof envelope.content_text === 'string') {
        body = envelope.content_text;
      }
    } catch {
      // Not an envelope.
    }
  }
  const json = /<JSON_DATA>\s*([\s\S]*?)\s*<\/JSON_DATA>/.exec(body)?.[1];

  return json ? (JSON.parse(json) as T[]) : [];
}

export function scopeTags(scope: string): Record<string, string> {
  return Object.fromEntries(
    scope
      .split(',')
      .filter((p) => p.includes(':'))
      .map((p) => [p.slice(0, p.indexOf(':')).trim(), p.slice(p.indexOf(':') + 1).trim()]),
  );
}

export function toSeries(row: Pick<TimeseriesRow, 'values' | 'start_time' | 'interval_ms'>): Series {
  return {
    start: Date.parse(row.start_time),
    intervalMs: row.interval_ms,
    values: row.values.split(',').map((v) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v))),
  };
}

/** First and last time each image tag ran, per environment, newest first. */
export function versionHistory(rows: TimeseriesRow[]): Map<string, VersionSeen[]> {
  const byEnv = new Map<string, VersionSeen[]>();
  for (const r of rows) {
    const { env, image_tag: tag } = scopeTags(r.scope);
    if (!env || !tag || tag === 'N/A') {
      continue;
    }
    const s = toSeries(r);
    const seen = s.values.flatMap((v, i) => (v ? [i] : []));
    if (!seen.length) {
      continue;
    }
    const list = byEnv.get(env) ?? [];
    list.push({ tag, firstSeen: s.start + seen[0] * s.intervalMs, lastSeen: s.start + seen[seen.length - 1] * s.intervalMs });
    byEnv.set(env, list);
  }
  for (const list of byEnv.values()) {
    list.sort((a, b) => b.lastSeen - a.lastSeen || b.firstSeen - a.firstSeen);
  }

  return byEnv;
}

/** Index-wise sum of aligned series; a point is null when every series is null there. */
export function sumSeries(list: Series[]): Series | undefined {
  if (!list.length) {
    return undefined;
  }
  const length = Math.max(...list.map((s) => s.values.length));
  const values = Array.from({ length }, (_, i) => {
    const points = list.map((s) => s.values[i]).filter((v): v is number => v !== null && v !== undefined);

    return points.length ? points.reduce((a, b) => a + b, 0) : null;
  });

  return { start: list[0].start, intervalMs: list[0].intervalMs, values };
}

const scale = (s: Series | undefined, factor: number): Series | undefined => s && { ...s, values: s.values.map((v) => (v === null ? null : v * factor)) };

function textOf(result: Awaited<ReturnType<typeof upstream.callTool>>): string {
  const text = (result.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  if (result.isError) {
    throw new Error(`Datadog: ${text.slice(0, 300) || 'call failed'}`);
  }

  return text;
}

async function pool<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]);
      }
    }),
  );

  return out;
}

export function normalizeServicesConfig(input: Partial<ServicesConfig>): ServicesConfig {
  const clean = (list: unknown): string[] => [...new Set((Array.isArray(list) ? list : []).map((v) => String(v).trim()).filter(Boolean))];
  const next = { services: clean(input.services), envs: clean(input.envs) };
  if (!next.services.length || !next.envs.length) {
    throw new Error('Select at least one service and one environment.');
  }
  const bad = [...next.services, ...next.envs].find((n) => !NAME.test(n));
  if (bad) {
    throw new Error(`"${bad}" is not a plain Datadog service or environment name.`);
  }

  return next;
}

/** Services view: versions, CPU, memory, pods and log errors of the services the user picked, from Datadog. */
export class ServicesHealth {
  private cache = new Map<Range, { at: number; view: ServicesView }>();

  config(): ServicesConfig | undefined {
    return settings.get<ServicesConfig | null>(CONFIG_KEY, null) ?? undefined;
  }

  saveConfig(input: Partial<ServicesConfig>): ServicesConfig {
    const next = normalizeServicesConfig(input);
    settings.set(CONFIG_KEY, next);
    this.cache.clear();

    return next;
  }

  async view(range: Range, refresh = false): Promise<ServicesView> {
    const cached = this.cache.get(range);
    if (!refresh && cached && Date.now() - cached.at < CACHE_MS) {
      return cached.view;
    }
    const config = this.config();
    if (!config) {
      throw new Error('Pick the services to show first.');
    }
    const server = monitoring.datadogServer();
    if (!server) {
      throw new Error('No Datadog MCP server is configured. Add it on the MCP Servers page.');
    }
    await monitoring.waitForStartup(60_000);
    const to = Date.now();
    const from = to - RANGES[range];
    const historyFrom = to - HISTORY_DAYS * 86_400_000;
    const app = datadogAppUrl(upstream.config(server)?.url);
    const [logs, items] = await Promise.all([
      this.logCounts(server, config, range).then(
        (counts) => ({ counts, error: undefined }),
        (e: Error) => ({ counts: new Map<string, { errors: number; warnings: number }>(), error: e.message }),
      ),
      pool(config.services, CONCURRENCY, (service) =>
        this.service(server, service, config.envs, range).catch((e: Error): ServiceHealth => ({ service, envs: [], error: e.message })),
      ),
    ]);
    for (const item of items) {
      for (const env of config.envs) {
        let e = item.envs.find((x) => x.env === env);
        if (!e) {
          e = { env, current: [], versions: [], errors: 0, warnings: 0, logsUrl: '' };
          item.envs.push(e);
        }
        Object.assign(e, logs.counts.get(`${item.service}|${env}`) ?? { errors: 0, warnings: 0 });
        e.logsUrl = logsUrl(app, `service:${item.service} env:${env} status:(error OR warn)`, from, to);
      }
      item.envs.sort((a, b) => config.envs.indexOf(a.env) - config.envs.indexOf(b.env));
    }
    const view: ServicesView = { range, from, to, historyFrom, fetchedAt: Date.now(), items, logsError: logs.error };
    this.cache.set(range, { at: Date.now(), view });

    return view;
  }

  private async service(server: string, service: string, envs: string[], range: Range): Promise<ServiceHealth> {
    const scope = `kube_container_name:${service} AND (${envs.map((e) => `env:${e}`).join(' OR ')})`;
    const q = {
      running: `sum:kubernetes.containers.running{${scope}} by {env,image_tag}`,
      restarts: `sum:kubernetes.containers.restarts{${scope}} by {env}`,
      cpuRequest: `sum:kubernetes.cpu.requests{${scope}} by {env}`,
      cpuLimit: `sum:kubernetes.cpu.limits{${scope}} by {env}`,
      memoryRequest: `sum:kubernetes.memory.requests{${scope}} by {env}`,
      memoryLimit: `sum:kubernetes.memory.limits{${scope}} by {env}`,
      cpu: `sum:kubernetes.cpu.usage.total{${scope}} by {env}`,
      memory: `sum:kubernetes.memory.working_set{${scope}} by {env}`,
    };
    const metric = async (args: Record<string, unknown>, intent: string): Promise<string> =>
      textOf(await upstream.callTool(server, 'get_datadog_metric', { ...args, max_tokens: 20000, telemetry: { intent } }, 'services'));
    const [now, history, usage] = await Promise.all([
      metric(
        {
          queries: (['running', 'restarts', 'cpuRequest', 'cpuLimit', 'memoryRequest', 'memoryLimit'] as const).map((k) => ({
            query: q[k],
            aggregator: 'last',
          })),
          response_format: 'scalar',
          from: NOW_WINDOW,
          to: 'now',
        },
        'Current image tags, pods and resource settings of a service for the services view',
      ),
      metric(
        { queries: [q.running], from: `now-${HISTORY_DAYS}d`, to: 'now', interval: HISTORY_INTERVAL_MS, raw_data: true },
        'Image tag history of a service for the services view',
      ),
      metric(
        { queries: [q.cpu, q.memory], from: `now-${range}`, to: 'now', interval: Math.round(RANGES[range] / POINTS), raw_data: true },
        'CPU and memory timeline of a service for the services view',
      ),
    ]);
    const scalars = datadogRows<ScalarRow>(now);
    const usageRows = datadogRows<TimeseriesRow & { expression: string }>(usage);
    const versions = versionHistory(datadogRows<TimeseriesRow>(history));
    const value = (key: keyof typeof q, env: string): number | undefined => {
      const v = scalars.find((r) => r.groups.env === env && typeof r.values[q[key]] === 'number')?.values[q[key]];

      return typeof v === 'number' ? v : undefined;
    };
    const series = (key: 'cpu' | 'memory', env: string): Series | undefined =>
      sumSeries(usageRows.filter((r) => r.expression === q[key] && scopeTags(r.scope).env === env).map(toSeries));

    return {
      service,
      envs: envs.map((env) => ({
        env,
        current: scalars
          .filter((r) => r.groups.env === env && r.groups.image_tag && r.groups.image_tag !== 'N/A' && (r.values[q.running] ?? 0) > 0)
          .map((r) => ({ tag: r.groups.image_tag, pods: Math.round(r.values[q.running] ?? 0) }))
          .sort((a, b) => compareVersions(b.tag, a.tag)),
        versions: versions.get(env) ?? [],
        restarts: value('restarts', env),
        cpu: scale(series('cpu', env), 1e-9),
        cpuRequest: value('cpuRequest', env),
        cpuLimit: value('cpuLimit', env),
        memory: series('memory', env),
        memoryRequest: value('memoryRequest', env),
        memoryLimit: value('memoryLimit', env),
        errors: 0,
        warnings: 0,
        logsUrl: '',
      })),
    };
  }

  private async logCounts(server: string, config: ServicesConfig, range: Range): Promise<Map<string, { errors: number; warnings: number }>> {
    const text = textOf(
      await upstream.callTool(
        server,
        'analyze_datadog_logs',
        {
          sql_query: 'SELECT service, env, status, count(*) AS c FROM logs GROUP BY service, env, status',
          filter: `status:(error OR warn) service:(${config.services.join(' OR ')}) env:(${config.envs.join(' OR ')})`,
          from: `now-${range}`,
          to: 'now',
          telemetry: { intent: 'Count error and warning logs per service and environment for the services view' },
        },
        'services',
      ),
    );
    const counts = new Map<string, { errors: number; warnings: number }>();
    for (const r of parseTsv(text)) {
      const key = `${r.service}|${r.env}`;
      const c = counts.get(key) ?? { errors: 0, warnings: 0 };
      const n = Math.round(Number(r.c ?? 0)) || 0;
      if (/^warn/i.test(r.status ?? '')) {
        c.warnings += n;
      } else {
        c.errors += n;
      }
      counts.set(key, c);
    }

    return counts;
  }
}

export const servicesHealth = new ServicesHealth();
