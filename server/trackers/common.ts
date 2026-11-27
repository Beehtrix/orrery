import type { StateCategory, WorkItem } from './types.js';

const CLOSED_STATES = new Set(['done', 'closed', 'removed', 'completed', 'resolved', 'canceled', 'cancelled', "won't do", 'duplicate']);

export function isOpenState(state: string): boolean {
  return !CLOSED_STATES.has(state.toLowerCase());
}

/** Board order: by rank, unranked items last in their current order. */
export function sortByRank(items: WorkItem[]): WorkItem[] {
  return [...items].sort((a, b) => (a.rank === b.rank ? 0 : a.rank === undefined ? 1 : b.rank === undefined ? -1 : a.rank - b.rank));
}

/** Same link, ignoring case and a trailing slash. */
export function sameUrl(a: string, b: string): boolean {
  const n = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
  return n(a) === n(b);
}

/** How the item is written in commits, branches and messages. */
export function refOf(item: Pick<WorkItem, 'id' | 'key'>): string {
  return item.key ?? `#${item.id}`;
}

/** Branch name for the item: AB#12 and PROJ-7 stay as they are, #12 becomes issue-12. */
export function branchRef(item: Pick<WorkItem, 'id' | 'key'>): string {
  const ref = refOf(item);
  return ref.startsWith('#') ? `issue-${item.id}` : ref;
}

/** Maps a provider state type to the shared categories. */
export function categoryOf(kind: string): StateCategory {
  const k = kind.toLowerCase().replace(/[\s_-]/g, '');
  if (['backlog', 'unstarted', 'new', 'todo', 'proposed', 'triage', 'opened', 'open'].includes(k)) {
    return 'Proposed';
  }
  if (['started', 'indeterminate', 'inprogress', 'active'].includes(k)) {
    return 'InProgress';
  }
  if (['review', 'inreview', 'resolved'].includes(k)) {
    return 'Resolved';
  }
  if (['canceled', 'cancelled', 'removed', 'duplicate'].includes(k)) {
    return 'Removed';
  }
  return ['completed', 'done', 'closed'].includes(k) ? 'Completed' : 'InProgress';
}

/**
 * Work on the item has not started: its state is in the "not started" category of the tracker's workflow
 * (New, Approved, To Do, Open, Backlog...), or, without the workflow, its name says so.
 */
export function isNotStarted(state: string, workflow: { name: string; category?: string }[] = []): boolean {
  const known = workflow.find((s) => s.name.toLowerCase() === state.toLowerCase());
  return (known?.category ?? categoryOf(state)) === 'Proposed' || (!known && /^(approved|ready|selected for development)$/i.test(state));
}

/**
 * Type of an item for trackers without item types (Trello, ClickUp, Asana, monday): an item under another is a Task,
 * an item labelled or tagged "bug" a Bug, any other a User Story, as for GitHub and Linear issues.
 */
export function typeFromLabels(hasParent: boolean, labels: string[]): string {
  return hasParent ? 'Task' : labels.some((l) => l.trim().toLowerCase() === 'bug') ? 'Bug' : 'User Story';
}

/** What a link attached to an item is, from its URL. */
export function linkKindOf(url: string, fallback = 'Hyperlink'): string {
  if (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(url)) {
    return 'GitHub Pull Request';
  }
  if (/\/merge_requests\/\d+/.test(url)) {
    return 'Merge Request';
  }
  if (/\/_git\/[^/]+\/pullrequest\/\d+/i.test(url)) {
    return 'Pull Request';
  }
  return fallback;
}

/** http(s) URLs written in a text, in order, without duplicates. */
export function urlsIn(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>()"'\]]+/g) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:!?]+$/, '')))];
}

/** Plain text of an HTML fragment, for trackers that store Markdown. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<code>([^<]*)<\/code>/gi, '`$1`')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, '[$2]($1)')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Hours from a provider value that may be seconds (Jira) or points. */
export function hoursFromSeconds(seconds: unknown): number | undefined {
  return typeof seconds === 'number' ? Math.round((seconds / 3600) * 100) / 100 : undefined;
}

export interface HttpOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  contentType?: string;
  /** Sent as is (multipart form), instead of `body` as JSON. */
  form?: FormData;
  /** Retries once on 429 after the wait the service asks for, at most this long. */
  retryOn429MaxMs?: number;
}

/**
 * How long a 429 asks to wait: the Retry-After header in seconds (Asana, Slack, Discord, monday), else an
 * X-RateLimit-Reset epoch in seconds (ClickUp). Undefined when the response says neither.
 */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const after = Number(headers.get('retry-after'));
  if (headers.get('retry-after') !== null && Number.isFinite(after) && after >= 0) {
    return after * 1000;
  }
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (headers.get('x-ratelimit-reset') !== null && Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - now);
  }
  return undefined;
}

/** JSON over HTTP with a readable error; `label` names the service in messages. */
export async function requestJson<T>(label: string, url: string, headers: Record<string, string>, init: HttpOptions = {}): Promise<T> {
  const send = (): Promise<Response> =>
    fetch(url, {
      method: init.method ?? 'GET',
      headers: { Accept: 'application/json', ...headers, ...init.headers, ...(init.body !== undefined && !init.form ? { 'Content-Type': init.contentType ?? 'application/json' } : {}) },
      body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      signal: AbortSignal.timeout(60_000),
    });
  let res = await send();
  if (res.status === 429 && init.retryOn429MaxMs) {
    const wait = retryAfterMs(res.headers);
    if (wait !== undefined && wait <= init.retryOn429MaxMs) {
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, wait));
      res = await send();
    }
  }
  if (!res.ok) {
    throw new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const text = await res.text();

  return (text ? JSON.parse(text) : undefined) as T;
}
