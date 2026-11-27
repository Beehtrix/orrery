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
}

/** JSON over HTTP with a readable error; `label` names the service in messages. */
export async function requestJson<T>(label: string, url: string, headers: Record<string, string>, init: HttpOptions = {}): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { Accept: 'application/json', ...headers, ...init.headers, ...(init.body !== undefined ? { 'Content-Type': init.contentType ?? 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const text = await res.text();

  return (text ? JSON.parse(text) : undefined) as T;
}
