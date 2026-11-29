import { hoursFromSeconds, htmlToText, requestJson, sameUrl } from './common.js';
import { requireToken } from './credentials.js';
import { keepTypes } from './github.js';
import { errorMessage } from '../util.js';
import type {
  ArtifactLink,
  FieldUpdate,
  Iteration,
  TeamMember,
  Tracker,
  TrackerArea,
  WorkItem,
  BoardLoad,
  WorkItemSource,
  WorkItemState,
  WorkItemViewKind,
} from './types.js';

const PER_PAGE = 100;
const MAX_ITEMS = 500;
const GRAPHQL_BATCH = 50;

interface GlUser {
  id: number;
  username: string;
  name?: string;
}

interface GlIssue {
  id: number;
  iid: number;
  title: string;
  description?: string | null;
  state: string;
  web_url: string;
  labels?: string[];
  issue_type?: string;
  assignees?: GlUser[];
  assignee?: GlUser | null;
  milestone?: { id: number; title: string } | null;
  time_stats?: { time_estimate?: number; total_time_spent?: number };
}

interface GlMilestone {
  id: number;
  title: string;
  state: string;
  start_date?: string | null;
  due_date?: string | null;
  expired?: boolean | null;
}

interface Hierarchy {
  iid: number;
  parentIid?: number;
  children: number[];
}

/** GitLab Issues: milestones are the sprints, child tasks come from the work item hierarchy (GraphQL). */
export class GitLabTracker implements Tracker {
  readonly kind = 'gitlab' as const;
  private readonly base: string;

  constructor(private readonly area: TrackerArea) {
    this.base = (area.organization.trim() || 'https://gitlab.com').replace(/\/+$/, '');
  }

  private get projectPath(): string {
    return this.area.project.trim();
  }

  private get api(): string {
    return `${this.base}/api/v4/projects/${encodeURIComponent(this.projectPath)}`;
  }

  private request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
    return requestJson<T>('GitLab', url, { 'PRIVATE-TOKEN': requireToken('gitlab', 'GitLab') }, { method, body });
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const r = await requestJson<{ data?: T; errors?: { message: string }[] }>(
      'GitLab GraphQL',
      `${this.base}/api/graphql`,
      { Authorization: `Bearer ${requireToken('gitlab', 'GitLab')}` },
      { method: 'POST', body: { query, variables } },
    );
    if (r.errors?.length || !r.data) {
      throw new Error(`GitLab GraphQL: ${r.errors?.map((e) => e.message).join('; ') ?? 'no data'}`);
    }

    return r.data;
  }

  private async list<T>(url: string, max = MAX_ITEMS): Promise<T[]> {
    const all: T[] = [];
    const sep = url.includes('?') ? '&' : '?';
    for (let page = 1; all.length < max; page++) {
      const r = await this.request<T[]>(`${url}${sep}per_page=${PER_PAGE}&page=${page}`);
      all.push(...r);
      if (r.length < PER_PAGE) {
        break;
      }
    }

    return all.slice(0, max);
  }

  async load(view: WorkItemViewKind = 'sprint', iterationId?: string): Promise<BoardLoad> {
    const iterations = await this.iterations();
    const current = iterations.find((i) => i.timeFrame === 'current');
    const iteration = view === 'sprint' ? (iterationId ? iterations.find((i) => i.id === iterationId) : current) : undefined;
    if (view === 'sprint' && iterationId && !iteration) {
      throw new Error(`Sprint ${iterationId} is not one of the team's iterations`);
    }
    const source: WorkItemSource = view === 'sprint' ? 'sprint' : 'backlog';
    const roots =
      view === 'sprint' ? (iteration ? await this.issues(`milestone=${encodeURIComponent(iteration.id)}&state=all`) : []) : await this.issues('state=opened');
    const issues = new Map<number, { issue: GlIssue; source: WorkItemSource; parentIid?: number; context?: boolean }>(
      roots.map((issue) => [issue.iid, { issue, source }]),
    );
    const hierarchy = await this.hierarchy(roots.map((i) => i.iid));
    for (const h of hierarchy) {
      const node = issues.get(h.iid);
      if (node && h.parentIid !== undefined) {
        node.parentIid = h.parentIid;
      }
    }
    const childIids = [...new Set(hierarchy.flatMap((h) => h.children))].filter((iid) => !issues.has(iid));
    for (const child of await this.byIids(childIids)) {
      issues.set(child.iid, { issue: child, source: 'backlog' });
    }
    for (const h of hierarchy) {
      for (const c of h.children) {
        const node = issues.get(c);
        if (node) {
          node.parentIid = h.iid;
        }
      }
    }
    if (view === 'sprint') {
      const missing = [...new Set([...issues.values()].map((n) => n.parentIid).filter((p): p is number => p !== undefined && !issues.has(p)))];
      for (const parent of await this.byIids(missing)) {
        issues.set(parent.iid, { issue: parent, source: 'backlog', context: true });
      }
    }
    let items = [...issues.values()].map((n) => ({ ...this.toItem(n.issue, n.source, n.parentIid), ...(n.context ? { context: true } : {}) }));
    if (view === 'backlog' && this.area.workItemTypes.length) {
      items = keepTypes(items, this.area.workItemTypes);
    }

    return {
      view,
      iteration,
      iterations,
      items,
    };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const issues = await this.byIids(ids);
    const parents = new Map<number, number>();
    for (const h of await this.hierarchy(issues.map((i) => i.iid))) {
      if (h.parentIid !== undefined) {
        parents.set(h.iid, h.parentIid);
      }
    }
    const order = new Map(ids.map((id, index) => [id, index]));

    return issues.map((i) => this.toItem(i, 'backlog', parents.get(i.iid))).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  async children(id: number): Promise<WorkItem[]> {
    const iids = (await this.hierarchy([id])).flatMap((h) => h.children);

    return (await this.byIids(iids)).map((i) => this.toItem(i, 'backlog', id));
  }

  async states(): Promise<WorkItemState[]> {
    return [
      { name: 'Open', category: 'Proposed' },
      { name: 'Closed', category: 'Completed' },
    ];
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const put: Record<string, unknown> = {};
    if (fields.state) {
      const state = fields.state.toLowerCase();
      if (state === 'closed') {
        put.state_event = 'close';
      } else if (state === 'open' || state === 'opened') {
        put.state_event = 'reopen';
      } else {
        throw new Error(`GitLab issues are Open or Closed, not "${fields.state}"`);
      }
    }
    if (fields.title) {
      put.title = fields.title;
    }
    if (fields.description !== undefined) {
      put.description = htmlToText(fields.description);
    }
    if (fields.assignee !== undefined) {
      put.assignee_ids = fields.assignee ? [await this.userId(fields.assignee)] : [];
    }
    if (Object.keys(put).length) {
      await this.request(`${this.api}/issues/${id}`, 'PUT', put);
    }
    if (fields.originalEstimate !== undefined) {
      const hours = Number(fields.originalEstimate);
      if (fields.originalEstimate === '') {
        await this.request(`${this.api}/issues/${id}/reset_time_estimate`, 'POST');
      } else if (Number.isFinite(hours) && hours >= 0) {
        await this.request(`${this.api}/issues/${id}/time_estimate?duration=${encodeURIComponent(`${Math.round(hours * 60)}m`)}`, 'POST');
      }
    }

    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const parentIssue = await this.request<GlIssue>(`${this.api}/issues/${parent.id}`);
    const created = await this.request<GlIssue>(`${this.api}/issues`, 'POST', {
      title: fields.title ?? '',
      description: fields.description ? htmlToText(fields.description) : '',
      issue_type: 'task',
      ...(parentIssue.milestone ? { milestone_id: parentIssue.milestone.id } : {}),
      ...(fields.assignee ? { assignee_ids: [await this.userId(fields.assignee)] } : {}),
    });
    try {
      const r = await this.graphql<{ workItemUpdate?: { errors?: string[] } }>(
        'mutation($input: WorkItemUpdateInput!) { workItemUpdate(input: $input) { errors } }',
        { input: { id: `gid://gitlab/WorkItem/${created.id}`, hierarchyWidget: { parentId: `gid://gitlab/WorkItem/${parentIssue.id}` } } },
      );
      if (r.workItemUpdate?.errors?.length) {
        throw new Error(r.workItemUpdate.errors.join('; '));
      }
    } catch {
      await this.request(`${this.api}/issues/${created.iid}/links`, 'POST', { target_project_id: this.projectPath, target_issue_iid: parentIssue.iid }).catch(
        (e: unknown) => console.warn(`GitLab issue #${created.iid} was created but not linked to #${parentIssue.iid}: ${errorMessage(e)}`),
      );
    }
    if (fields.originalEstimate) {
      await this.update(created.iid, { originalEstimate: fields.originalEstimate }).catch((e: unknown) =>
        console.warn(`GitLab issue #${created.iid} was created without its estimate: ${errorMessage(e)}`),
      );
    }

    return created.iid;
  }

  async comments(id: number): Promise<string[]> {
    return (await this.list<{ body?: string; system?: boolean }>(`${this.api}/issues/${id}/notes?sort=asc&order_by=created_at`))
      .filter((n) => !n.system)
      .map((n) => n.body ?? '');
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.request(`${this.api}/issues/${id}/notes`, 'POST', { body: htmlToText(html) });
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const r = await this.request<{ web_url?: string }[]>(`${this.api}/issues/${id}/related_merge_requests`);
    const links: ArtifactLink[] = [];
    for (const mr of r) {
      if (mr.web_url && !links.some((l) => sameUrl(l.url, mr.web_url ?? ''))) {
        links.push({ kind: 'Merge Request', url: mr.web_url });
      }
    }

    return links;
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    const target = url.trim().replace(/\/+$/, '').toLowerCase();
    if ((await this.comments(id)).some((c) => c.toLowerCase().includes(target))) {
      return false;
    }
    await this.request(`${this.api}/issues/${id}/notes`, 'POST', { body: comment ? `${comment}: ${url}` : url });

    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    const members = await this.list<GlUser & { state?: string }>(`${this.api}/members/all`);

    return members
      .filter((m) => m.state !== 'blocked')
      .map((m) => ({ name: m.name || m.username, email: m.username, id: String(m.id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const u = await this.request<GlUser>(`${this.base}/api/v4/user`);

    return u ? { name: u.name || u.username, email: u.username, id: String(u.id) } : undefined;
  }

  /** Issues in board order when the instance supports it, else in the default order. */
  private async issues(query: string): Promise<GlIssue[]> {
    try {
      return await this.list<GlIssue>(`${this.api}/issues?${query}&order_by=relative_position&sort=asc`);
    } catch {
      return this.list<GlIssue>(`${this.api}/issues?${query}`);
    }
  }

  private async byIids(iids: number[]): Promise<GlIssue[]> {
    const found: GlIssue[] = [];
    const unique = [...new Set(iids)];
    for (let i = 0; i < unique.length; i += PER_PAGE) {
      const query = unique
        .slice(i, i + PER_PAGE)
        .map((iid) => `iids[]=${iid}`)
        .join('&');
      found.push(...(await this.request<GlIssue[]>(`${this.api}/issues?${query}&per_page=${PER_PAGE}&state=all`)));
    }

    return found;
  }

  private async userId(username: string): Promise<number> {
    const users = await this.request<GlUser[]>(`${this.base}/api/v4/users?username=${encodeURIComponent(username)}`);
    if (!users.length) {
      throw new Error(`GitLab has no user ${username}`);
    }

    return users[0].id;
  }

  /** Parent and children of the issues from the work item hierarchy; [] when GraphQL is unavailable. */
  private async hierarchy(iids: number[]): Promise<Hierarchy[]> {
    const result: Hierarchy[] = [];
    for (let i = 0; i < iids.length; i += GRAPHQL_BATCH) {
      try {
        const data = await this.graphql<{
          project?: {
            workItems?: { nodes?: { iid: string; widgets?: { parent?: { iid: string } | null; children?: { nodes?: { iid: string }[] } }[] }[] };
          } | null;
        }>(
          'query($p: ID!, $iids: [String!]) { project(fullPath: $p) { workItems(iids: $iids, first: 100) { nodes { iid widgets { ... on WorkItemWidgetHierarchy { parent { iid } children(first: 100) { nodes { iid } } } } } } } }',
          { p: this.projectPath, iids: iids.slice(i, i + GRAPHQL_BATCH).map(String) },
        );
        for (const node of data.project?.workItems?.nodes ?? []) {
          const widget = node.widgets?.find((w) => w.children || w.parent);
          result.push({
            iid: Number(node.iid),
            parentIid: widget?.parent ? Number(widget.parent.iid) : undefined,
            children: (widget?.children?.nodes ?? []).map((c) => Number(c.iid)),
          });
        }
      } catch {
        break;
      }
    }

    return result;
  }

  private toItem(issue: GlIssue, source: WorkItemSource, parentIid?: number): WorkItem {
    const labels = (issue.labels ?? []).map((l) => l.toLowerCase());
    const assignee = issue.assignees?.[0] ?? issue.assignee ?? undefined;
    const type = parentIid !== undefined || issue.issue_type === 'task' ? 'Task' : labels.includes('bug') ? 'Bug' : 'User Story';

    return {
      id: issue.iid,
      key: `#${issue.iid}`,
      type,
      title: issue.title,
      state: issue.state === 'closed' ? 'Closed' : 'Open',
      iterationPath: issue.milestone?.title,
      parentId: parentIid,
      description: issue.description ?? undefined,
      originalEstimate: issue.time_stats?.time_estimate ? hoursFromSeconds(issue.time_stats.time_estimate) : undefined,
      completedWork: issue.time_stats?.total_time_spent ? hoursFromSeconds(issue.time_stats.total_time_spent) : undefined,
      assignedTo: assignee ? { name: assignee.name || assignee.username, email: assignee.username } : undefined,
      url: issue.web_url,
      source,
    };
  }

  private async iterations(): Promise<Iteration[]> {
    const milestones = await this.list<GlMilestone>(`${this.api}/milestones`);
    const today = new Date().toISOString().slice(0, 10);
    const active = milestones.filter((m) => m.state === 'active' && !(m.expired && m.due_date && m.due_date < today));
    const current =
      active.find((m) => (m.start_date ?? '') <= today && !!m.due_date && today <= m.due_date) ??
      active.filter((m) => m.due_date && m.due_date >= today).sort((a, b) => (a.due_date ?? '').localeCompare(b.due_date ?? ''))[0];
    const sorted = [...milestones].sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999'));

    return sorted.map((m) => ({
      id: m.title,
      name: m.title,
      path: m.title,
      timeFrame: m === current ? 'current' : active.includes(m) ? 'future' : 'past',
      startDate: m.start_date ?? undefined,
      finishDate: m.due_date ?? undefined,
    }));
  }
}
