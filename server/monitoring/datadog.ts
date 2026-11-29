import type { Finding, LogEntry } from './types.js';

const ID = /^[\w.:-]{4,80}$/;
const IN_TEXT = /correlation[\s_.-]?id["'\s:=]+["']?([\w-]{8,64})/i;
const HOUR = 3600_000;

/** Datadog web app for the site the Datadog MCP server points at (mcp.us3.datadoghq.com -> us3.datadoghq.com). */
export function datadogAppUrl(mcpUrl?: string): string {
  const host = (/^https?:\/\/([^/:]+)/i.exec(mcpUrl ?? '')?.[1] ?? '').toLowerCase();
  const m = /^(?:mcp\.)?(?:(us\d|ap\d)\.)?(datadoghq\.(?:com|eu)|ddog-gov\.com)$/.exec(host);
  if (!m) {
    return 'https://app.datadoghq.com';
  }
  return m[1] ? `https://${m[1]}.${m[2]}` : `https://app.${m[2]}`;
}

/** Matches the id wherever services log it: attribute CorrelationId, correlation.id, or the message text. */
export function correlationQuery(id: string): string {
  return `@CorrelationId:${id} OR @correlation.id:${id} OR "${id}"`;
}

export function logsUrl(app: string, query: string, fromMs: number, toMs: number): string {
  const p = new URLSearchParams({ query, from_ts: String(Math.floor(fromMs)), to_ts: String(Math.ceil(toMs)), live: 'false', stream_sort: 'desc' });
  return `${app}/logs?${p.toString()}`;
}

export interface LogsLinkInput {
  correlationId?: string;
  service?: string;
  env?: string;
  /** Extra Datadog query terms, used as given. */
  query?: string;
  /** ISO time the window is centered on; now when missing. */
  at?: string;
  /** Half the width of the window. */
  minutes?: number;
}

const DEFAULT_LINK_MINUTES = 30;
const MAX_LINK_MINUTES = 24 * 60;
const TAG_VALUE = /^[\w.:-]{1,80}$/;

/** Datadog Logs Explorer link for a test case: its correlation id (and the service and environment) in a window around the call. */
export function evidenceLogsUrl(app: string, input: LogsLinkInput, now = Date.now()): string {
  const id = input.correlationId?.trim();
  if (id && !ID.test(id)) {
    throw new Error('correlationId must be the id as logged (letters, digits, - . : _).');
  }
  for (const [name, value] of [
    ['service', input.service],
    ['env', input.env],
  ] as const) {
    if (value && !TAG_VALUE.test(value)) {
      throw new Error(`${name} must be a plain Datadog tag value.`);
    }
  }
  const terms = [input.service && `service:${input.service}`, input.env && `env:${input.env}`, id && `(${correlationQuery(id)})`, input.query?.trim()].filter(
    Boolean,
  );
  if (!terms.length) {
    throw new Error('Give a correlationId, a service and env, or a query.');
  }
  const at = input.at ? Date.parse(input.at) : now;
  if (!Number.isFinite(at)) {
    throw new Error('at must be an ISO date and time.');
  }
  const half = Math.min(Math.max(input.minutes ?? DEFAULT_LINK_MINUTES, 1), MAX_LINK_MINUTES) * 60_000;

  return logsUrl(app, terms.join(' '), at - half, at + half);
}

export function correlationIdIn(text: string): string | undefined {
  return IN_TEXT.exec(text)?.[1];
}

const GUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Every correlation id a line mentions ("CorrelationId a and b" lists several). */
export function correlationIdsIn(text: string): string[] {
  if (!/correlation/i.test(text)) {
    return [];
  }
  const guids = text.match(GUID) ?? [];
  const first = correlationIdIn(text);
  return [...new Set(guids.length ? guids : first ? [first] : [])];
}

const words = (s: string): string =>
  s
    .replace(/[\r\n].*$/s, '')
    .replace(/[^\w\s.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();

/**
 * Normalizes the log lines of each finding: fills the correlation id from the message, adds evidence lines that
 * mention a correlation id, and builds the Datadog links (around the log time, or the report window).
 */
export function enrichFindings(findings: Finding[], app: string, windowFrom: string, windowTo: string): Finding[] {
  const from = Date.parse(windowFrom) - HOUR;
  const to = Date.parse(windowTo) + HOUR;
  return findings.map((f) => {
    const logs: LogEntry[] = (f.logs ?? []).map((l) => ({ ...l, correlationId: l.correlationId?.trim() || correlationIdIn(l.message) }));
    for (const e of f.evidence ?? []) {
      for (const id of correlationIdsIn(e)) {
        if (!logs.some((l) => l.correlationId === id)) {
          logs.push({ message: e, correlationId: id, service: f.service, env: f.env });
        }
      }
    }
    return {
      ...f,
      evidence: f.evidence ?? [],
      logs: logs.map((l) => {
        const at = Date.parse(l.timestamp ?? '');
        const [a, b] = Number.isFinite(at) ? [at - HOUR, at + HOUR] : [from, to];
        const id = l.correlationId && ID.test(l.correlationId) ? l.correlationId : undefined;
        const service = words(l.service ?? f.service).replace(/\s/g, '');
        const env = words(l.env ?? f.env).replace(/\s/g, '');
        const text = words(l.message);
        const fallback = [service && `service:${service}`, env && `env:${env}`, text && `"${text}"`].filter(Boolean).join(' ');
        return {
          ...l,
          correlationId: id ?? l.correlationId,
          correlationUrl: id ? logsUrl(app, correlationQuery(id), a, b) : undefined,
          url: logsUrl(app, id ? correlationQuery(id) : fallback, a, b),
        };
      }),
    };
  });
}
