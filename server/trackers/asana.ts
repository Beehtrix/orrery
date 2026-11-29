import { categoryOf, htmlToText, linkKindOf, requestJson, sameUrl, typeFromLabels } from './common.js';
import { requireToken } from './credentials.js';
import { keepTypes } from './github.js';
import { RemoteRefs } from './refs.js';
import type { ArtifactLink, BoardLoad, FieldUpdate, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemState, WorkItemViewKind } from './types.js';

/**
 * Asana API (https://developers.asana.com/reference/). Personal access tokens go in `Authorization: Bearer`, bodies
 * and responses are wrapped in `data`, lists page with `limit` (1-100) and `next_page.offset`. A 429 carries
 * Retry-After in seconds.
 */
const API = 'https://app.asana.com/api/1.0';
const PAGE = 100;
const MAX_PAGES = 10;
/** Asana advises fetching subtasks one level at a time; the board reads them for this many parents at most. */
const MAX_PARENTS = 25;
const TASK_FIELDS =
  'name,notes,completed,assignee,assignee.name,parent,num_subtasks,memberships.project.name,memberships.section.name,permalink_url,modified_at';
const COMPLETED = 'Completed';
/** State of a subtask that is in no section of the project. */
const OPEN = 'Open';

interface Ref {
  gid: string;
  name?: string;
}

interface AsanaTask {
  gid: string;
  name: string;
  notes?: string;
  completed?: boolean;
  assignee?: Ref | null;
  parent?: Ref | null;
  num_subtasks?: number;
  memberships?: { project?: Ref; section?: Ref }[];
  permalink_url?: string;
}

interface AsanaUser {
  gid: string;
  name?: string;
  email?: string;
}

interface Paged<T> {
  data: T[];
  next_page?: { offset?: string } | null;
}

/**
 * Asana: one project's incomplete tasks, its sections as the states plus Completed (the task's completed flag), and
 * subtasks as the child tasks. Asana has no sprints. Subtasks outside the project's sections are Open or Completed.
 */
export class AsanaTracker implements Tracker {
  readonly kind = 'asana' as const;
  private readonly refs: RemoteRefs;
  private project?: Promise<{ workspace: string; sections: Ref[] }>;
  private users?: Promise<AsanaUser[]>;

  constructor(private readonly area: TrackerArea) {
    this.refs = new RemoteRefs(`asana:${area.project.trim()}`);
  }

  private get projectGid(): string {
    return this.area.project.trim();
  }

  private call<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
    return requestJson<T>(
      'Asana',
      `${API}${path}`,
      { Authorization: `Bearer ${requireToken('asana', 'Asana')}` },
      { method, body: data === undefined ? undefined : { data }, retryOn429MaxMs: 60_000 },
    );
  }

  private async all<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let offset: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const r = await this.call<Paged<T>>(`${path}${sep}limit=${PAGE}${offset ? `&offset=${encodeURIComponent(offset)}` : ''}`);
      items.push(...r.data);
      offset = r.next_page?.offset ?? undefined;
      if (!offset) {
        break;
      }
    }
    return items;
  }

  private projectInfo(): Promise<{ workspace: string; sections: Ref[] }> {
    const gid = encodeURIComponent(this.projectGid);
    this.project ??= Promise.all([
      this.call<{ data: { workspace?: Ref } }>(`/projects/${gid}?opt_fields=name,workspace`),
      this.all<Ref>(`/projects/${gid}/sections?opt_fields=name`),
    ]).then(([p, sections]) => {
      if (!p.data.workspace?.gid) {
        throw new Error(`Asana did not return the workspace of project ${this.projectGid}`);
      }
      return { workspace: p.data.workspace.gid, sections };
    });
    this.project.catch(() => (this.project = undefined));
    return this.project;
  }

  /** People of the workspace with their email (Asana sorts them by name and returns at most 2000). */
  private workspaceUsers(): Promise<AsanaUser[]> {
    this.users ??= this.projectInfo().then(({ workspace }) => this.all<AsanaUser>(`/workspaces/${encodeURIComponent(workspace)}/users?opt_fields=name,email`));
    this.users.catch(() => (this.users = undefined));
    return this.users;
  }

  async load(view: WorkItemViewKind = 'sprint'): Promise<BoardLoad> {
    if (view === 'sprint') {
      return { view, iterations: [], items: [] };
    }
    const [, tasks, users] = await Promise.all([
      this.projectInfo(),
      // "Only return tasks that are either incomplete or that have been completed since this time": now = incomplete.
      this.all<AsanaTask>(`/projects/${encodeURIComponent(this.projectGid)}/tasks?completed_since=now&opt_fields=${TASK_FIELDS}`),
      this.workspaceUsers().catch(() => [] as AsanaUser[]),
    ]);
    const parents = tasks.filter((t) => (t.num_subtasks ?? 0) > 0).slice(0, MAX_PARENTS);
    const subtasks: AsanaTask[] = [];
    for (const p of parents) {
      subtasks.push(...(await this.subtasksOf(p.gid)).filter((s) => !s.completed));
    }
    const seen = new Set(tasks.map((t) => t.gid));
    let items = [...tasks, ...subtasks.filter((s) => !seen.has(s.gid))].map((t, i) => this.toItem(t, users, i));
    if (this.area.workItemTypes.length) {
      items = keepTypes(items, this.area.workItemTypes);
    }
    return { view, iterations: [], items };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const users = await this.workspaceUsers().catch(() => [] as AsanaUser[]);
    const tasks = await Promise.all(this.refs.remotes(ids).map((r) => this.task(r).catch(() => undefined)));
    const byId = new Map(tasks.filter((t): t is AsanaTask => !!t).map((t) => [this.refs.local(t.gid), this.toItem(t, users)]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async children(id: number): Promise<WorkItem[]> {
    const users = await this.workspaceUsers().catch(() => [] as AsanaUser[]);
    return (await this.subtasksOf(this.refs.remote(id))).map((t, i) => this.toItem(t, users, i));
  }

  /** Sections of the project for its items; Open for subtasks, which are in no section. Both end with Completed. */
  async states(type: string): Promise<WorkItemState[]> {
    const done = { name: COMPLETED, category: 'Completed' };
    if (type.toLowerCase() === 'task') {
      return [{ name: OPEN, category: 'Proposed' }, done];
    }
    return [...(await this.projectInfo()).sections.map((s) => ({ name: s.name ?? '', category: categoryOf(s.name ?? '') })), done];
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const remote = this.refs.remote(id);
    const data: Record<string, unknown> = {};
    if (fields.state) {
      const target = fields.state.toLowerCase();
      if (target === COMPLETED.toLowerCase()) {
        data.completed = true;
      } else if (target === OPEN.toLowerCase()) {
        data.completed = false;
      } else {
        const section = (await this.projectInfo()).sections.find((s) => s.name?.toLowerCase() === target);
        if (!section) {
          throw new Error(`The Asana project has no section "${fields.state}"`);
        }
        // "Add a task to a specific, existing section. This will remove the task from other sections of the project."
        await this.call(`/sections/${encodeURIComponent(section.gid)}/addTask`, 'POST', { task: remote });
        data.completed = false;
      }
    }
    if (fields.title) {
      data.name = fields.title;
    }
    if (fields.description !== undefined) {
      data.notes = htmlToText(fields.description);
    }
    if (fields.assignee !== undefined) {
      // "A string identifying a user. This can either be the string "me", an email, or the gid of a user."
      data.assignee = fields.assignee ? await this.userRef(fields.assignee) : null;
    }
    if (Object.keys(data).length) {
      await this.call(`/tasks/${encodeURIComponent(remote)}`, 'PUT', data);
    }
    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const r = await this.call<{ data: { gid: string } }>(`/tasks/${encodeURIComponent(this.refs.remote(parent.id))}/subtasks`, 'POST', {
      name: fields.title ?? '',
      ...(fields.description ? { notes: htmlToText(fields.description) } : {}),
      ...(fields.assignee ? { assignee: await this.userRef(fields.assignee) } : {}),
    });
    return this.refs.local(r.data.gid);
  }

  async comments(id: number): Promise<string[]> {
    const stories = await this.all<{ text?: string; created_at?: string; resource_subtype?: string }>(
      `/tasks/${encodeURIComponent(this.refs.remote(id))}/stories?resource_subtype=comment_added&opt_fields=text,created_at,resource_subtype`,
    );
    return stories
      .filter((s) => s.resource_subtype === 'comment_added' && s.text)
      .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
      .map((s) => s.text!);
  }

  async addComment(id: number, html: string): Promise<void> {
    // Plain text: html_text accepts only Asana's own tags and rejects anything else with a 400.
    await this.call(`/tasks/${encodeURIComponent(this.refs.remote(id))}/stories`, 'POST', { text: htmlToText(html) });
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const attachments = await this.all<{ name?: string; view_url?: string | null; permanent_url?: string | null }>(
      `/attachments?parent=${encodeURIComponent(this.refs.remote(id))}&opt_fields=name,view_url,permanent_url,resource_subtype`,
    );
    return attachments.flatMap((a) => {
      const url = a.view_url || a.permanent_url;
      return url ? [{ kind: linkKindOf(url), url }] : [];
    });
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    // The attachment endpoint documents multipart/form-data only; an external attachment needs its url and name.
    const form = new FormData();
    form.set('parent', this.refs.remote(id));
    form.set('resource_subtype', 'external');
    form.set('url', url);
    form.set('name', comment || url);
    await requestJson(
      'Asana',
      `${API}/attachments`,
      { Authorization: `Bearer ${requireToken('asana', 'Asana')}` },
      { method: 'POST', form, retryOn429MaxMs: 60_000 },
    );
    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    return (await this.workspaceUsers()).filter((u) => u.email).map(person);
  }

  async me(): Promise<TeamMember | undefined> {
    const r = await this.call<{ data: AsanaUser }>('/users/me?opt_fields=name,email');
    return r.data ? person(r.data) : undefined;
  }

  private async task(remote: string): Promise<AsanaTask> {
    return (await this.call<{ data: AsanaTask }>(`/tasks/${encodeURIComponent(remote)}?opt_fields=${TASK_FIELDS}`)).data;
  }

  private subtasksOf(remote: string): Promise<AsanaTask[]> {
    return this.all<AsanaTask>(`/tasks/${encodeURIComponent(remote)}/subtasks?opt_fields=${TASK_FIELDS}`);
  }

  /** The email or gid Asana takes as an assignee, from what the people picker sends. */
  private async userRef(who: string): Promise<string> {
    const w = who.trim();
    if (w.includes('@') || /^\d+$/.test(w) || w === 'me') {
      return w;
    }
    const u = (await this.workspaceUsers()).find((x) => x.name?.toLowerCase() === w.toLowerCase());
    if (!u) {
      throw new Error(`Asana has no user ${who} in the workspace`);
    }
    return u.gid;
  }

  private toItem(t: AsanaTask, users: AsanaUser[], rank?: number): WorkItem {
    const section = t.memberships?.find((m) => m.project?.gid === this.projectGid)?.section?.name;
    const state = t.completed ? COMPLETED : (section ?? OPEN);
    const email = t.assignee ? users.find((u) => u.gid === t.assignee!.gid)?.email : undefined;
    return {
      id: this.refs.local(t.gid),
      type: typeFromLabels(!!t.parent, []),
      title: t.name,
      state,
      stateCategory: t.completed ? 'Completed' : section ? categoryOf(section) : 'Proposed',
      parentId: t.parent ? this.refs.local(t.parent.gid) : undefined,
      description: t.notes || undefined,
      assignedTo: t.assignee ? { name: t.assignee.name ?? email ?? t.assignee.gid, email } : undefined,
      // Asana returns a project's tasks "ordered by their priority within the project".
      rank,
      url: t.permalink_url ?? '',
      source: 'backlog',
    };
  }
}

function person(u: AsanaUser): TeamMember {
  return { name: u.name || u.email || u.gid, email: u.email ?? '', id: u.gid };
}
