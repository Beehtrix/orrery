import { categoryOf, htmlToText, linkKindOf, requestJson, sameUrl, sortByRank, typeFromLabels, urlsIn } from './common.js';
import { requireToken } from './credentials.js';
import { keepTypes } from './github.js';
import { RemoteRefs } from './refs.js';
import type { ArtifactLink, BoardLoad, FieldUpdate, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemState, WorkItemViewKind } from './types.js';

/**
 * ClickUp API v2 (https://developer.clickup.com/reference/). Personal tokens start with pk_ and are sent as
 * `Authorization: {token}`, without Bearer. 100 requests a minute per token on most plans; a 429 carries
 * X-RateLimit-Reset (Unix seconds).
 */
const API = 'https://api.clickup.com/api/v2';
/** Get Tasks returns 100 tasks a page. */
const MAX_PAGES = 10;
const COMMENT_PAGES = 4;
const MS_PER_HOUR = 3_600_000;

interface CuUser {
  id: number;
  username?: string | null;
  email?: string | null;
}

interface CuStatus {
  status: string;
  type?: string;
  orderindex?: number | string;
}

interface CuTask {
  id: string;
  custom_id?: string | null;
  name: string;
  text_content?: string | null;
  description?: string | null;
  markdown_description?: string | null;
  status?: CuStatus | null;
  orderindex?: string | number | null;
  /** Objects in Get Task; the Get Tasks schema types them as strings. */
  assignees?: (CuUser | string)[];
  tags?: { name?: string }[];
  parent?: string | null;
  time_estimate?: number | string | null;
  url: string;
  subtasks?: CuTask[];
}

interface CuComment {
  id: string;
  comment_text?: string;
  date?: string;
}

/** ClickUp: one List's tasks; its statuses are the states and subtasks the child tasks. No sprint API is documented. */
export class ClickUpTracker implements Tracker {
  readonly kind = 'clickup' as const;
  private readonly refs: RemoteRefs;
  private list?: Promise<{ name: string; statuses: CuStatus[] }>;

  constructor(private readonly area: TrackerArea) {
    this.refs = new RemoteRefs(`clickup:${area.project.trim()}`);
  }

  private get listId(): string {
    return encodeURIComponent(this.area.project.trim());
  }

  private call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    return requestJson<T>('ClickUp', `${API}${path}`, { Authorization: requireToken('clickup', 'ClickUp') }, { method, body, retryOn429MaxMs: 60_000 });
  }

  private listInfo(): Promise<{ name: string; statuses: CuStatus[] }> {
    this.list ??= this.call<{ name: string; statuses?: CuStatus[] }>(`/list/${this.listId}`).then((l) => ({
      name: l.name,
      statuses: [...(l.statuses ?? [])].sort((a, b) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0)),
    }));
    this.list.catch(() => (this.list = undefined));
    return this.list;
  }

  async load(view: WorkItemViewKind = 'sprint'): Promise<BoardLoad> {
    if (view === 'sprint') {
      return { view, iterations: [], items: [] };
    }
    const [{ statuses }, tasks] = await Promise.all([this.listInfo(), this.listTasks()]);
    const finished = new Set(statuses.filter((s) => isFinished(s)).map((s) => s.status.toLowerCase()));
    let items = this.toItems(
      tasks.filter((t) => !finished.has((t.status?.status ?? '').toLowerCase())),
      statuses,
    );
    if (this.area.workItemTypes.length) {
      items = keepTypes(items, this.area.workItemTypes);
    }
    return { view, iterations: [], items: sortByRank(items) };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const { statuses } = await this.listInfo();
    const tasks = await Promise.all(this.refs.remotes(ids).map((r) => this.task(r).catch(() => undefined)));
    const byId = new Map(
      this.toItems(
        tasks.filter((t): t is CuTask => !!t),
        statuses,
      ).map((w) => [w.id, w]),
    );
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async children(id: number): Promise<WorkItem[]> {
    const { statuses } = await this.listInfo();
    const task = await this.call<CuTask>(`/task/${encodeURIComponent(this.refs.remote(id))}?include_subtasks=true&include_markdown_description=true`);
    return sortByRank(this.toItems(task.subtasks ?? [], statuses));
  }

  async states(): Promise<WorkItemState[]> {
    return (await this.listInfo()).statuses.map((s) => ({ name: s.status, category: stateCategory(s) }));
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const remote = this.refs.remote(id);
    const body: Record<string, unknown> = {};
    if (fields.state) {
      const status = (await this.listInfo()).statuses.find((s) => s.status.toLowerCase() === fields.state!.toLowerCase());
      if (!status) {
        throw new Error(`The ClickUp list has no status "${fields.state}"`);
      }
      body.status = status.status;
    }
    if (fields.title) {
      body.name = fields.title;
    }
    if (fields.description !== undefined) {
      // "To clear the task description, include Description with " "".
      body.description = fields.description ? htmlToText(fields.description) : ' ';
    }
    const estimate = hoursToMs(fields.originalEstimate);
    if (estimate !== undefined) {
      body.time_estimate = estimate;
    }
    if (fields.assignee !== undefined) {
      const current = (await this.task(remote)).assignees?.flatMap((a) => (typeof a === 'object' && a ? [a.id] : [])) ?? [];
      const target = fields.assignee ? await this.userId(fields.assignee) : undefined;
      body.assignees = { add: target !== undefined && !current.includes(target) ? [target] : [], rem: current.filter((c) => c !== target) };
    }
    if (Object.keys(body).length) {
      await this.call(`/task/${encodeURIComponent(remote)}`, 'PUT', body);
    }
    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const estimate = hoursToMs(fields.originalEstimate);
    const task = await this.call<CuTask>(`/list/${this.listId}/task`, 'POST', {
      name: fields.title ?? '',
      ...(fields.description ? { description: htmlToText(fields.description) } : {}),
      // "The parent task ID you include can be a subtask, but must be in the same List specified in the path parameter."
      parent: this.refs.remote(parent.id),
      ...(fields.assignee ? { assignees: [await this.userId(fields.assignee)] } : {}),
      ...(estimate ? { time_estimate: estimate } : {}),
    });
    return this.refs.local(task.id);
  }

  async comments(id: number): Promise<string[]> {
    return (await this.commentList(this.refs.remote(id))).map((c) => c.comment_text ?? '').filter(Boolean);
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.call(`/task/${encodeURIComponent(this.refs.remote(id))}/comment`, 'POST', { comment_text: htmlToText(html), notify_all: false });
  }

  /**
   * ClickUp v2 attaches files only (multipart upload) and links tasks to tasks only, so links are the URLs written in
   * the task description and in its comments.
   */
  async links(id: number): Promise<ArtifactLink[]> {
    const remote = this.refs.remote(id);
    const [task, comments] = await Promise.all([this.task(remote), this.commentList(remote)]);
    const text = [task.markdown_description ?? task.text_content ?? '', ...comments.map((c) => c.comment_text ?? '')].join('\n');
    return urlsIn(text).map((url) => ({ kind: linkKindOf(url), url }));
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    await this.call(`/task/${encodeURIComponent(this.refs.remote(id))}/comment`, 'POST', {
      comment_text: comment ? `${comment}: ${url}` : url,
      notify_all: false,
    });
    return true;
  }

  /** People with explicit access to the List (ClickUp leaves out access through a Team, Folder or Space), and you. */
  async teamMembers(): Promise<TeamMember[]> {
    const [r, me] = await Promise.all([this.call<{ members?: CuUser[] }>(`/list/${this.listId}/member`), this.me().catch(() => undefined)]);
    const people = (r.members ?? []).map(person);
    if (me && !people.some((p) => p.id === me.id)) {
      people.push(me);
    }
    return people.filter((p) => p.email).sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const r = await this.call<{ user?: CuUser }>('/user');
    return r.user ? person(r.user) : undefined;
  }

  private task(remote: string): Promise<CuTask> {
    return this.call<CuTask>(`/task/${encodeURIComponent(remote)}?include_markdown_description=true`);
  }

  /** Open tasks and subtasks of the List, 100 a page (page starts at 0) until `last_page`. */
  private async listTasks(): Promise<CuTask[]> {
    const all: CuTask[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.call<{ tasks?: CuTask[]; last_page?: boolean }>(
        `/list/${this.listId}/task?page=${page}&subtasks=true&include_closed=false&include_markdown_description=true`,
      );
      all.push(...(r.tasks ?? []));
      if (r.last_page !== false || !r.tasks?.length) {
        break;
      }
    }
    return all;
  }

  /** Comments oldest first. ClickUp returns the 25 newest; older ones page by the date and id of the last one. */
  private async commentList(remote: string): Promise<CuComment[]> {
    const all: CuComment[] = [];
    let next = '';
    for (let page = 0; page < COMMENT_PAGES; page++) {
      const r = await this.call<{ comments?: CuComment[] }>(`/task/${encodeURIComponent(remote)}/comment${next}`);
      const batch = r.comments ?? [];
      all.push(...batch);
      const last = batch[batch.length - 1];
      if (batch.length < 25 || !last?.date) {
        break;
      }
      next = `?start=${encodeURIComponent(last.date)}&start_id=${encodeURIComponent(last.id)}`;
    }
    return all.sort((a, b) => Number(a.date ?? 0) - Number(b.date ?? 0));
  }

  private async userId(who: string): Promise<number> {
    const w = who.trim().toLowerCase();
    const people = await this.teamMembers();
    const p = people.find((x) => x.email.toLowerCase() === w || x.id === who.trim() || x.name.toLowerCase() === w);
    if (!p?.id) {
      throw new Error(`${who} has no explicit access to the ClickUp list`);
    }
    return Number(p.id);
  }

  private toItems(tasks: CuTask[], statuses: CuStatus[]): WorkItem[] {
    return tasks.map((t) => {
      const status = statuses.find((s) => s.status.toLowerCase() === (t.status?.status ?? '').toLowerCase()) ?? t.status ?? undefined;
      const assignee = t.assignees?.find((a): a is CuUser => typeof a === 'object' && !!a);
      const estimate = Number(t.time_estimate);
      return {
        id: this.refs.local(t.id),
        key: t.custom_id || t.id,
        type: typeFromLabels(
          !!t.parent,
          (t.tags ?? []).map((x) => x.name ?? ''),
        ),
        title: t.name,
        state: t.status?.status ?? '',
        stateCategory: status ? stateCategory(status) : undefined,
        parentId: t.parent ? this.refs.local(t.parent) : undefined,
        description: t.markdown_description ?? t.text_content ?? t.description ?? undefined,
        originalEstimate:
          t.time_estimate !== null && t.time_estimate !== undefined && Number.isFinite(estimate) ? Math.round((estimate / MS_PER_HOUR) * 100) / 100 : undefined,
        assignedTo: assignee ? { name: assignee.username || assignee.email || String(assignee.id), email: assignee.email ?? undefined } : undefined,
        rank: t.orderindex !== null && t.orderindex !== undefined && Number.isFinite(Number(t.orderindex)) ? Number(t.orderindex) : undefined,
        url: t.url,
        source: 'backlog' as const,
      };
    });
  }
}

/** ClickUp status types: open (not started), custom (in progress), closed (finished); "done" is read as finished too. */
function stateCategory(s: CuStatus): string {
  return s.type ? categoryOf(s.type === 'custom' ? 'inprogress' : s.type) : categoryOf(s.status);
}

function isFinished(s: CuStatus): boolean {
  const c = stateCategory(s);
  return c === 'Completed' || c === 'Removed';
}

function person(u: CuUser): TeamMember {
  return { name: u.username || u.email || String(u.id), email: u.email ?? '', id: String(u.id) };
}

/** Hours as the milliseconds ClickUp keeps time estimates in; undefined when not set, 0 clears. */
function hoursToMs(hours: string | undefined): number | undefined {
  if (hours === undefined) {
    return undefined;
  }
  if (hours === '') {
    return 0;
  }
  const h = Number(hours);
  return Number.isFinite(h) && h >= 0 ? Math.round(h * MS_PER_HOUR) : undefined;
}
