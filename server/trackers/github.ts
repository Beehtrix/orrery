import { htmlToText, requestJson, sameUrl } from './common.js';
import { requireToken } from './credentials.js';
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

const API = 'https://api.github.com';
const PER_PAGE = 100;
const MAX_ITEMS = 500;
const MAX_DEPTH = 3;

interface GhUser {
  login: string;
  name?: string | null;
  id?: number;
}

interface GhIssue {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  state: string;
  html_url: string;
  labels?: (string | { name?: string })[];
  assignee?: GhUser | null;
  milestone?: { number: number; title: string } | null;
  pull_request?: unknown;
  type?: { name?: string } | null;
  sub_issues_summary?: { total?: number };
}

interface GhMilestone {
  number: number;
  title: string;
  state: string;
  due_on?: string | null;
  created_at?: string;
}

interface Node {
  issue: GhIssue;
  source: WorkItemSource;
  parentId?: number;
  context?: boolean;
}

/** GitHub Issues: milestones are the sprints, sub-issues the child tasks. */
export class GitHubTracker implements Tracker {
  readonly kind = 'github' as const;

  constructor(private readonly area: TrackerArea) {}

  private get repo(): string {
    return `${API}/repos/${encodeURIComponent(this.area.organization.trim())}/${encodeURIComponent(this.area.project.trim())}`;
  }

  private request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
    return requestJson<T>(
      'GitHub',
      url,
      {
        Authorization: `Bearer ${requireToken('github', 'GitHub')}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'orrery',
      },
      { method, body },
    );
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
    const iterations = await this.iterations().catch((e: unknown) => {
      // The first call of a load: a 404 here means the repository itself is not there for this token.
      if (/\b404\b/.test(String(e))) {
        throw new Error(
          `GitHub repository ${this.area.organization}/${this.area.project} was not found, or your GitHub sign-in cannot read it. Check the owner and repository of the board in Settings > Work tracking.`,
        );
      }
      throw e;
    });
    const current = iterations.find((i) => i.timeFrame === 'current');
    const iteration = view === 'sprint' ? (iterationId ? iterations.find((i) => i.id === iterationId) : current) : undefined;
    if (view === 'sprint' && iterationId && !iteration) {
      throw new Error(`Sprint ${iterationId} is not one of the team's iterations`);
    }
    const roots =
      view === 'sprint' ? (iteration ? await this.issues(`milestone=${encodeURIComponent(iteration.id)}&state=all`) : []) : await this.issues('state=open');
    const nodes = new Map<number, Node>(roots.map((issue) => [issue.number, { issue, source: view === 'sprint' ? 'sprint' : 'backlog' }]));
    await this.expand(nodes, roots);
    if (view === 'sprint') {
      await this.addParents(
        nodes,
        [...nodes.values()].filter((n) => n.source === 'sprint' && n.parentId === undefined),
      );
    }
    let items = [...nodes.values()].map((n) => this.toItem(n));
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
    let issue: GhIssue;
    try {
      issue = await this.request<GhIssue>(`${this.repo}/issues/${id}`);
    } catch (e) {
      if (/\b(404|410)\b/.test(String(e))) {
        return undefined;
      }
      throw e;
    }
    if (issue.pull_request) {
      return undefined;
    }

    return this.toItem({ issue, source: 'backlog', parentId: (await this.parentOf(id))?.number });
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const found: WorkItem[] = [];
    for (let i = 0; i < ids.length; i += 10) {
      found.push(...(await Promise.all(ids.slice(i, i + 10).map((id) => this.item(id)))).filter((w): w is WorkItem => !!w));
    }

    return found;
  }

  async children(id: number): Promise<WorkItem[]> {
    const nodes = new Map<number, Node>();
    const parent = await this.request<GhIssue>(`${this.repo}/issues/${id}`);
    await this.expand(nodes, [parent]);

    return [...nodes.values()].map((n) => this.toItem(n));
  }

  async states(): Promise<WorkItemState[]> {
    return [
      { name: 'Open', category: 'Proposed' },
      { name: 'Closed', category: 'Completed' },
    ];
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const patch: Record<string, unknown> = {};
    if (fields.state) {
      const state = fields.state.toLowerCase();
      if (state === 'closed') {
        Object.assign(patch, { state: 'closed', state_reason: 'completed' });
      } else if (state === 'open') {
        patch.state = 'open';
      } else {
        throw new Error(`GitHub issues are Open or Closed, not "${fields.state}"`);
      }
    }
    if (fields.title) {
      patch.title = fields.title;
    }
    if (fields.description !== undefined) {
      patch.body = htmlToText(fields.description);
    }
    if (fields.assignee !== undefined) {
      patch.assignees = fields.assignee ? [fields.assignee] : [];
    }
    if (Object.keys(patch).length) {
      await this.request(`${this.repo}/issues/${id}`, 'PATCH', patch);
    }

    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const parentIssue = await this.request<GhIssue>(`${this.repo}/issues/${parent.id}`);
    const created = await this.request<GhIssue>(`${this.repo}/issues`, 'POST', {
      title: fields.title ?? '',
      body: fields.description ? htmlToText(fields.description) : '',
      ...(parentIssue.milestone ? { milestone: parentIssue.milestone.number } : {}),
      ...(fields.assignee ? { assignees: [fields.assignee] } : {}),
    });
    await this.request(`${this.repo}/issues/${parent.id}/sub_issues`, 'POST', { sub_issue_id: created.id });

    return created.number;
  }

  async comments(id: number): Promise<string[]> {
    return (await this.list<{ body?: string | null }>(`${this.repo}/issues/${id}/comments`)).map((c) => c.body ?? '');
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.request(`${this.repo}/issues/${id}/comments`, 'POST', { body: htmlToText(html) });
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const events = await this.list<{ event?: string; source?: { issue?: { html_url?: string; pull_request?: unknown } } }>(
      `${this.repo}/issues/${id}/timeline`,
    );
    const links: ArtifactLink[] = [];
    for (const e of events) {
      const url = e.source?.issue?.html_url;
      if (e.event === 'cross-referenced' && e.source?.issue?.pull_request && url && !links.some((l) => sameUrl(l.url, url))) {
        links.push({ kind: 'GitHub Pull Request', url });
      }
    }

    return links;
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    const target = url.trim().replace(/\/+$/, '').toLowerCase();
    if ((await this.comments(id)).some((c) => c.toLowerCase().includes(target))) {
      return false;
    }
    await this.request(`${this.repo}/issues/${id}/comments`, 'POST', { body: comment ? `${comment}: ${url}` : url });

    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    return (await this.list<GhUser>(`${this.repo}/assignees`))
      .map((u) => ({ name: u.login, email: u.login, id: u.id ? String(u.id) : undefined }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const u = await this.request<GhUser>(`${API}/user`);

    return u ? { name: u.name || u.login, email: u.login, id: u.id ? String(u.id) : undefined } : undefined;
  }

  private async issues(query: string): Promise<GhIssue[]> {
    return (await this.list<GhIssue>(`${this.repo}/issues?${query}`)).filter((i) => !i.pull_request);
  }

  private async subIssues(number: number): Promise<GhIssue[]> {
    return (await this.list<GhIssue>(`${this.repo}/issues/${number}/sub_issues`)).filter((i) => !i.pull_request);
  }

  private async parentOf(number: number): Promise<GhIssue | undefined> {
    try {
      return await this.request<GhIssue>(`${this.repo}/issues/${number}/parent`);
    } catch {
      return undefined;
    }
  }

  /** Loads the sub-issues (all states) of the issues that have some and records their parent. */
  private async expand(nodes: Map<number, Node>, parents: GhIssue[]): Promise<void> {
    let level = parents.filter((i) => (i.sub_issues_summary?.total ?? 0) > 0);
    for (let depth = 0; depth < MAX_DEPTH && level.length && nodes.size < MAX_ITEMS; depth++) {
      const next: GhIssue[] = [];
      for (let i = 0; i < level.length; i += 10) {
        const batch = level.slice(i, i + 10);
        const subs = await Promise.all(batch.map((p) => this.subIssues(p.number)));
        batch.forEach((p, index) => {
          for (const child of subs[index]) {
            const existing = nodes.get(child.number);
            if (existing) {
              existing.parentId = p.number;
              continue;
            }
            nodes.set(child.number, { issue: child, source: 'backlog', parentId: p.number });
            if ((child.sub_issues_summary?.total ?? 0) > 0) {
              next.push(child);
            }
          }
        });
      }
      level = next;
    }
  }

  /** Parents of sprint items that are not in the sprint, loaded for context. */
  private async addParents(nodes: Map<number, Node>, orphans: Node[]): Promise<void> {
    for (let i = 0; i < orphans.length; i += 10) {
      const batch = orphans.slice(i, i + 10);
      const parents = await Promise.all(batch.map((n) => this.parentOf(n.issue.number)));
      batch.forEach((n, index) => {
        const parent = parents[index];
        if (!parent) {
          return;
        }
        n.parentId = parent.number;
        if (!nodes.has(parent.number)) {
          nodes.set(parent.number, { issue: parent, source: 'backlog', context: true });
        }
      });
    }
  }

  private toItem(node: Node): WorkItem {
    const { issue } = node;
    const labels = (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')).toLowerCase());
    const type = node.parentId !== undefined ? 'Task' : labels.includes('bug') ? 'Bug' : issue.type?.name || 'User Story';

    return {
      id: issue.number,
      key: `#${issue.number}`,
      type,
      title: issue.title,
      state: issue.state === 'closed' ? 'Closed' : 'Open',
      iterationPath: issue.milestone?.title,
      parentId: node.parentId,
      description: issue.body ?? undefined,
      assignedTo: issue.assignee ? { name: issue.assignee.login, email: issue.assignee.login } : undefined,
      url: issue.html_url,
      source: node.source,
      ...(node.context ? { context: true } : {}),
    };
  }

  private async iterations(): Promise<Iteration[]> {
    const milestones = await this.list<GhMilestone>(`${this.repo}/milestones?state=all&sort=due_on&direction=asc`);
    const today = new Date().toISOString().slice(0, 10);
    const open = milestones.filter((m) => m.state === 'open');
    const current =
      open.filter((m) => m.due_on && m.due_on.slice(0, 10) >= today).sort((a, b) => (a.due_on ?? '').localeCompare(b.due_on ?? ''))[0] ??
      open.find((m) => !m.due_on);

    return milestones.map((m) => ({
      id: String(m.number),
      name: m.title,
      path: m.title,
      timeFrame: m.state !== 'open' ? 'past' : m === current ? 'current' : 'future',
      finishDate: m.due_on ?? undefined,
    }));
  }
}

/** Top-level items of the listed types, with everything below them. */
export function keepTypes(items: WorkItem[], types: string[]): WorkItem[] {
  const wanted = new Set(types.map((t) => t.toLowerCase()));
  const byId = new Map(items.map((w) => [w.id, w]));
  const top = (w: WorkItem, depth = 0): WorkItem => {
    const parent = w.parentId !== undefined ? byId.get(w.parentId) : undefined;

    return parent && depth < 10 ? top(parent, depth + 1) : w;
  };

  return items.filter((w) => wanted.has(top(w).type.toLowerCase()));
}
