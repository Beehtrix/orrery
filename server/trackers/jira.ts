import { categoryOf, hoursFromSeconds, htmlToText, requestJson, sameUrl, sortByRank } from './common.js';
import { jiraEmail, requireToken } from './credentials.js';
import type { ArtifactLink, FieldUpdate, Iteration, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemSnapshot, WorkItemSource, WorkItemState, WorkItemViewKind } from './types.js';

const FIELDS = ['summary', 'status', 'issuetype', 'parent', 'assignee', 'description', 'timeoriginalestimate', 'timeestimate', 'timespent'];
const PAGE = 100;
const MAX_ITEMS = 500;
const CLOSED_SPRINTS_KEPT = 10;

interface JiraUser {
  accountId?: string;
  name?: string;
  key?: string;
  displayName?: string;
  emailAddress?: string;
  active?: boolean;
}

interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    status?: { name: string };
    issuetype?: { name: string; subtask?: boolean };
    parent?: { id: string; key: string };
    assignee?: JiraUser | null;
    description?: unknown;
    timeoriginalestimate?: number | null;
    timeestimate?: number | null;
    timespent?: number | null;
  };
  renderedFields?: { description?: string | null };
}

interface JiraSprint {
  id: number;
  name: string;
  state: string;
  startDate?: string;
  endDate?: string;
}

interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
}

/** Jira Cloud (REST v3, ADF) and Jira Server/Data Center (REST v2, plain strings). */
export class JiraTracker implements Tracker {
  readonly kind = 'jira' as const;
  private readonly site: string;
  private readonly cloud: boolean;
  private boardId?: string;

  constructor(private readonly area: TrackerArea) {
    this.site = area.organization.trim().replace(/\/+$/, '');
    this.cloud = /\.atlassian\.net$/i.test(hostOf(this.site));
  }

  private get api(): string {
    return `${this.site}/rest/api/${this.cloud ? 3 : 2}`;
  }

  private get projectKey(): string {
    return this.area.project.trim();
  }

  private headers(): Record<string, string> {
    const token = requireToken('jira', 'Jira');
    const email = jiraEmail();

    return { Authorization: email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}` };
  }

  private request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
    return requestJson<T>('Jira', url, this.headers(), { method, body });
  }

  async load(view: WorkItemViewKind = 'sprint', iterationId?: string): Promise<WorkItemSnapshot> {
    const iterations = await this.iterations();
    const current = iterations.find((i) => i.timeFrame === 'current');
    const iteration = view === 'sprint' ? (iterationId ? iterations.find((i) => i.id === iterationId) : current) : undefined;
    if (view === 'sprint' && iterationId && !iteration) {
      throw new Error(`Sprint ${iterationId} is not one of the team's iterations`);
    }
    let roots: WorkItem[];
    if (view === 'sprint') {
      roots = iteration ? await this.search(`sprint = ${Number(iteration.id)} ORDER BY Rank ASC`, 'sprint') : [];
    } else {
      const types = new Set(this.area.workItemTypes.map((t) => t.toLowerCase()));
      const open = await this.search(`project = "${this.projectKey}" AND statusCategory != Done ORDER BY Rank ASC`, 'backlog');
      roots = types.size ? open.filter((w) => types.has(w.type.toLowerCase())) : open;
    }
    const children = await this.descendants(roots);
    const known = new Set([...roots, ...children].map((w) => w.id));
    const missing = view === 'sprint' ? [...new Set(roots.map((w) => w.parentId).filter((p): p is number => !!p && !known.has(p)))] : [];
    const parents = missing.length ? (await this.items(missing)).map((p) => ({ ...p, rank: undefined, context: true })) : [];

    return {
      team: { project: this.area.project, team: this.area.team, areaPath: this.area.areaPath, currentIterationPath: current?.path, currentIterationName: current?.name },
      view,
      iteration,
      iterations,
      items: sortByRank([...parents, ...roots, ...children]),
      source: 'rest',
    };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    try {
      const issue = await this.request<JiraIssue>(`${this.api}/issue/${id}?fields=${FIELDS.join(',')}&expand=renderedFields`);

      return this.toItem(issue, 'backlog');
    } catch (e) {
      if (/\b404\b/.test(String(e))) {
        return undefined;
      }
      throw e;
    }
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const unique = [...new Set(ids)];
    const found: WorkItem[] = [];
    for (let i = 0; i < unique.length; i += PAGE) {
      const chunk = unique.slice(i, i + PAGE);
      try {
        found.push(...(await this.search(`id in (${chunk.join(',')})`, 'backlog')));
      } catch {
        // JQL rejects the whole query when one id is unknown: read them one by one.
        const single = await Promise.all(chunk.map((id) => this.item(id)));
        found.push(...single.filter((w): w is WorkItem => !!w));
      }
    }
    const order = new Map(ids.map((id, index) => [id, index]));

    return found.map((w) => ({ ...w, rank: undefined })).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  async children(id: number): Promise<WorkItem[]> {
    const parent = await this.item(id);

    return parent ? sortByRank(await this.descendants([parent])) : [];
  }

  async states(type: string): Promise<WorkItemState[]> {
    const r = await this.request<{ name: string; subtask?: boolean; statuses: { name: string; statusCategory?: { key?: string } }[] }[]>(
      `${this.api}/project/${encodeURIComponent(this.projectKey)}/statuses`,
    );
    const matching = r.filter((t) => normalizeType(t.name, t.subtask).toLowerCase() === type.toLowerCase() || t.name.toLowerCase() === type.toLowerCase());
    const states = new Map<string, WorkItemState>();
    for (const status of (matching.length ? matching : r).flatMap((t) => t.statuses)) {
      if (!states.has(status.name.toLowerCase())) {
        states.set(status.name.toLowerCase(), { name: status.name, category: categoryOf(status.statusCategory?.key === 'new' ? 'proposed' : (status.statusCategory?.key ?? 'indeterminate')) });
      }
    }

    return [...states.values()];
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    if (fields.state) {
      await this.transition(id, fields.state);
    }
    if (fields.assignee !== undefined) {
      const value = fields.assignee || null;
      await this.request(`${this.api}/issue/${id}/assignee`, 'PUT', this.cloud ? { accountId: value } : { name: value });
    }
    const update = this.issueFields(fields);
    if (Object.keys(update).length) {
      await this.request(`${this.api}/issue/${id}`, 'PUT', { fields: update });
    }

    return this.item(id);
  }

  async createChild(parent: WorkItem, type: string, fields: FieldUpdate): Promise<number> {
    const meta = await this.request<{ issueTypes?: { id: string; name: string; subtask?: boolean }[]; values?: { id: string; name: string; subtask?: boolean }[] }>(
      `${this.api}/issue/createmeta/${encodeURIComponent(this.projectKey)}/issuetypes`,
    );
    const subtasks = (meta.issueTypes ?? meta.values ?? []).filter((t) => t.subtask);
    const issueType = subtasks.find((t) => t.name.toLowerCase() === type.toLowerCase()) ?? subtasks[0];
    if (!issueType) {
      throw new Error(`Jira project ${this.projectKey} has no sub-task issue type`);
    }
    const created = await this.request<{ id: string; key: string }>(`${this.api}/issue`, 'POST', {
      fields: {
        project: { key: this.projectKey },
        parent: parent.key ? { key: parent.key } : { id: String(parent.id) },
        issuetype: { id: issueType.id },
        summary: fields.title ?? '',
        ...this.issueFields({ description: fields.description, originalEstimate: fields.originalEstimate, remainingWork: fields.remainingWork }),
      },
    });

    return Number(created.id);
  }

  async comments(id: number): Promise<string[]> {
    const r = await this.request<{ comments?: { body?: unknown; renderedBody?: string }[] }>(`${this.api}/issue/${id}/comment?expand=renderedBody&maxResults=${MAX_ITEMS}`);

    // Server bodies are the raw wiki text (rendering would turn [MARKERS] into links); Cloud bodies are ADF.
    return (r.comments ?? []).map((c) => (typeof c.body === 'string' ? c.body : (c.renderedBody ?? adfText(c.body))));
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.request(`${this.api}/issue/${id}/comment`, 'POST', { body: this.richText(html) });
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const r = await this.request<{ object?: { url?: string; title?: string } }[]>(`${this.api}/issue/${id}/remotelink`);

    return r.filter((l) => l.object?.url).map((l) => ({ kind: l.object?.title || 'Web Link', url: l.object?.url ?? '' }));
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    await this.request(`${this.api}/issue/${id}/remotelink`, 'POST', { object: { url, title: comment || url } });

    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    const r = await this.request<JiraUser[]>(`${this.api}/user/assignable/search?project=${encodeURIComponent(this.projectKey)}&maxResults=200`);

    return r
      .filter((u) => u.active !== false)
      .map((u) => this.member(u))
      .filter((m) => m.email)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const u = await this.request<JiraUser>(`${this.api}/myself`);

    return u ? this.member(u) : undefined;
  }

  private member(u: JiraUser): TeamMember {
    const login = (this.cloud ? u.accountId : (u.name ?? u.key)) ?? '';

    return { name: u.displayName || login, email: login, id: u.accountId ?? u.key };
  }

  private async transition(id: number, state: string): Promise<void> {
    const r = await this.request<{ transitions: { id: string; name: string; to?: { name: string } }[] }>(`${this.api}/issue/${id}/transitions`);
    const target = state.toLowerCase();
    const transition = r.transitions.find((t) => t.to?.name.toLowerCase() === target) ?? r.transitions.find((t) => t.name.toLowerCase() === target);
    if (!transition) {
      const issue = await this.item(id);
      if (issue?.state.toLowerCase() === target) {
        return;
      }
      throw new Error(`Jira has no transition of ${issue?.key ?? id} to "${state}"`);
    }
    await this.request(`${this.api}/issue/${id}/transitions`, 'POST', { transition: { id: transition.id } });
  }

  private issueFields(fields: FieldUpdate): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (fields.title) {
      out.summary = fields.title;
    }
    if (fields.description !== undefined) {
      out.description = fields.description === '' ? null : this.richText(fields.description);
    }
    const timetracking: Record<string, string> = {};
    const original = jiraDuration(fields.originalEstimate);
    const remaining = jiraDuration(fields.remainingWork);
    if (original) {
      timetracking.originalEstimate = original;
    }
    if (remaining) {
      timetracking.remainingEstimate = remaining;
    }
    if (Object.keys(timetracking).length) {
      out.timetracking = timetracking;
    }

    return out;
  }

  private richText(html: string): unknown {
    const text = htmlToText(html);

    return this.cloud ? adfDoc(text) : text;
  }

  private async search(jql: string, source: WorkItemSource): Promise<WorkItem[]> {
    const issues: JiraIssue[] = [];
    if (this.cloud) {
      let nextPageToken: string | undefined;
      do {
        const r = await this.request<{ issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(`${this.api}/search/jql`, 'POST', {
          jql,
          fields: FIELDS,
          maxResults: PAGE,
          expand: 'renderedFields',
          ...(nextPageToken ? { nextPageToken } : {}),
        });
        issues.push(...(r.issues ?? []));
        nextPageToken = r.isLast === false || (r.isLast === undefined && r.nextPageToken) ? r.nextPageToken : undefined;
      } while (nextPageToken && issues.length < MAX_ITEMS);
    } else {
      let total = Infinity;
      while (issues.length < total && issues.length < MAX_ITEMS) {
        const r = await this.request<{ issues?: JiraIssue[]; total?: number }>(`${this.api}/search`, 'POST', { jql, fields: FIELDS, startAt: issues.length, maxResults: PAGE, expand: ['renderedFields'] });
        const page = r.issues ?? [];
        issues.push(...page);
        total = page.length ? (r.total ?? 0) : 0;
      }
    }

    return issues.slice(0, MAX_ITEMS).map((issue, index) => ({ ...this.toItem(issue, source), rank: index }));
  }

  /** Children, grandchildren... of the items (Jira hierarchies are at most a few levels deep). */
  private async descendants(roots: WorkItem[]): Promise<WorkItem[]> {
    const known = new Set(roots.map((w) => w.id));
    const found: WorkItem[] = [];
    let level = roots.map((w) => w.key).filter((k): k is string => !!k);
    for (let depth = 0; depth < 3 && level.length && found.length < MAX_ITEMS; depth++) {
      const next: WorkItem[] = [];
      for (let i = 0; i < level.length; i += 50) {
        const keys = level.slice(i, i + 50).map((k) => `"${k}"`);
        next.push(...(await this.search(`parent in (${keys.join(',')}) ORDER BY Rank ASC`, 'backlog')).filter((w) => !known.has(w.id)));
      }
      next.forEach((w) => known.add(w.id));
      found.push(...next);
      level = next.map((w) => w.key).filter((k): k is string => !!k);
    }

    return found;
  }

  private toItem(issue: JiraIssue, source: WorkItemSource): WorkItem {
    const f = issue.fields;
    const assignee = f.assignee ? this.member(f.assignee) : undefined;

    return {
      id: Number(issue.id),
      key: issue.key,
      type: normalizeType(f.issuetype?.name ?? 'Task', f.issuetype?.subtask),
      title: f.summary ?? '',
      state: f.status?.name ?? '',
      parentId: f.parent ? Number(f.parent.id) : undefined,
      description: issue.renderedFields?.description ?? (typeof f.description === 'string' ? f.description : f.description ? adfText(f.description) : undefined),
      originalEstimate: hoursFromSeconds(f.timeoriginalestimate),
      remainingWork: hoursFromSeconds(f.timeestimate),
      completedWork: hoursFromSeconds(f.timespent),
      assignedTo: assignee ? { name: assignee.name, email: assignee.email } : undefined,
      url: `${this.site}/browse/${issue.key}`,
      source,
    };
  }

  private async iterations(): Promise<Iteration[]> {
    const board = await this.board();
    if (!board) {
      return [];
    }
    const sprints: JiraSprint[] = [];
    for (let isLast = false; !isLast && sprints.length < MAX_ITEMS; ) {
      const r = await this.request<{ values?: JiraSprint[]; isLast?: boolean }>(`${this.site}/rest/agile/1.0/board/${encodeURIComponent(board)}/sprint?startAt=${sprints.length}&maxResults=50`);
      const page = r.values ?? [];
      sprints.push(...page);
      isLast = r.isLast !== false || !page.length;
    }
    const closed = sprints.filter((s) => s.state === 'closed').slice(-CLOSED_SPRINTS_KEPT);

    return [...closed, ...sprints.filter((s) => s.state !== 'closed')].map((s) => ({
      id: String(s.id),
      name: s.name,
      path: s.name,
      timeFrame: s.state === 'active' ? 'current' : s.state === 'future' ? 'future' : 'past',
      startDate: s.startDate,
      finishDate: s.endDate,
    }));
  }

  private async board(): Promise<string | undefined> {
    if (this.area.team.trim()) {
      return this.area.team.trim();
    }
    if (this.boardId === undefined) {
      const r = await this.request<{ values?: { id: number }[] }>(`${this.site}/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(this.projectKey)}&type=scrum`);
      this.boardId = r.values?.[0] ? String(r.values[0].id) : '';
    }

    return this.boardId || undefined;
  }
}

function hostOf(site: string): string {
  try {
    return new URL(site).hostname;
  } catch {
    return site;
  }
}

function normalizeType(name: string, subtask?: boolean): string {
  if (subtask || /^sub-?task$/i.test(name)) {
    return 'Task';
  }

  return name.toLowerCase() === 'story' ? 'User Story' : name;
}

/** Hours as Jira duration text ('4h'); undefined when empty or not a number. */
function jiraDuration(hours: string | undefined): string | undefined {
  const n = hours ? Number(hours) : NaN;

  return Number.isFinite(n) && n >= 0 ? `${Math.round(n * 100) / 100}h` : undefined;
}

function adfDoc(text: string): AdfNode {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim());

  return {
    type: 'doc',
    version: 1,
    content: (paragraphs.length ? paragraphs : ['']).map((p) => ({
      type: 'paragraph',
      content: p
        .split('\n')
        .flatMap((line, i): AdfNode[] => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    })),
  } as AdfNode;
}

function adfText(node: unknown): string {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const n = node as AdfNode;
  if (n.type === 'text') {
    return n.text ?? '';
  }
  if (n.type === 'hardBreak') {
    return '\n';
  }
  const inner = (n.content ?? []).map(adfText).join('');

  return n.type === 'paragraph' || n.type === 'heading' || n.type === 'listItem' ? `${inner}\n` : inner;
}
