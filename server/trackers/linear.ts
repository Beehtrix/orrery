import { categoryOf, htmlToText, requestJson, sameUrl, sortByRank } from './common.js';
import { requireToken } from './credentials.js';
import { keepTypes } from './github.js';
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

const API = 'https://api.linear.app/graphql';
const PAGE = 250;
const MAX_ITEMS = 500;
const MAX_DEPTH = 3;
const CYCLES = 30;

const ISSUE_FIELDS = `id number identifier title description url priority sortOrder estimate
  state { name type } assignee { name email } parent { number } labels { nodes { name } } children { nodes { number } } cycle { id name number }`;

interface LinearIssue {
  id: string;
  number: number;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  sortOrder?: number | null;
  estimate?: number | null;
  state?: { name: string; type: string } | null;
  assignee?: { name: string; email?: string | null } | null;
  parent?: { number: number } | null;
  labels?: { nodes: { name: string }[] };
  children?: { nodes: { number: number }[] };
  cycle?: { id: string; name?: string | null; number: number } | null;
}

interface Connection<T> {
  nodes: T[];
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
}

interface LinearTeam {
  id: string;
  key: string;
  states: { id: string; name: string; type: string }[];
}

interface LinearUser {
  id: string;
  name: string;
  email?: string | null;
  active?: boolean;
}

/** Linear: cycles are the sprints, sub-issues the child tasks. */
export class LinearTracker implements Tracker {
  readonly kind = 'linear' as const;
  private team?: Promise<LinearTeam>;

  constructor(private readonly area: TrackerArea) {}

  private get teamKey(): string {
    return this.area.project.trim();
  }

  private identifier(id: number): string {
    return `${this.teamKey}-${id}`;
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await requestJson<{ data?: T; errors?: { message: string }[] }>(
      'Linear',
      API,
      { Authorization: requireToken('linear', 'Linear') },
      { method: 'POST', body: { query, variables } },
    );
    if (r.errors?.length || !r.data) {
      throw new Error(`Linear: ${r.errors?.map((e) => e.message).join('; ') ?? 'no data'}`);
    }

    return r.data;
  }

  private teamInfo(): Promise<LinearTeam> {
    this.team ??= this.gql<{ teams: Connection<{ id: string; key: string; states: Connection<{ id: string; name: string; type: string }> }> }>(
      'query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key states(first: 100) { nodes { id name type } } } } }',
      { key: this.teamKey },
    ).then((r) => {
      const t = r.teams.nodes[0];
      if (!t) {
        throw new Error(`Linear has no team ${this.teamKey}`);
      }

      return { id: t.id, key: t.key, states: t.states.nodes };
    });
    this.team.catch(() => (this.team = undefined));

    return this.team;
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
      view === 'sprint'
        ? iteration
          ? await this.paginate(
              'cycle',
              'query($id: String!, $after: String) { cycle(id: $id) { issues(first: 250, after: $after) { nodes { ' +
                ISSUE_FIELDS +
                ' } pageInfo { hasNextPage endCursor } } } }',
              { id: iteration.id },
            )
          : []
        : await this.paginate(
            'issues',
            'query($key: String!, $after: String) { issues(first: 250, after: $after, filter: { team: { key: { eq: $key } }, state: { type: { nin: ["completed", "canceled"] } } }) { nodes { ' +
              ISSUE_FIELDS +
              ' } pageInfo { hasNextPage endCursor } } }',
            { key: this.teamKey },
          );
    const byNumber = new Map<number, WorkItem>(roots.map((i) => [i.number, this.toItem(i, source)]));
    let pending = roots;
    for (let depth = 0; depth < MAX_DEPTH && pending.length && byNumber.size < MAX_ITEMS; depth++) {
      const missing = [...new Set(pending.flatMap((i) => i.children?.nodes.map((c) => c.number) ?? []))].filter((n) => !byNumber.has(n));
      pending = await this.byNumbers(missing);
      pending.forEach((i) => byNumber.set(i.number, this.toItem(i, 'backlog')));
    }
    if (view === 'sprint') {
      const parents = [...new Set([...byNumber.values()].map((w) => w.parentId).filter((p): p is number => p !== undefined && !byNumber.has(p)))];
      (await this.byNumbers(parents)).forEach((i) => byNumber.set(i.number, { ...this.toItem(i, 'backlog'), context: true }));
    }
    let items = [...byNumber.values()];
    if (view === 'backlog' && this.area.workItemTypes.length) {
      items = keepTypes(items, this.area.workItemTypes);
    }

    return {
      view,
      iteration,
      iterations,
      items: sortByRank(items),
    };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const order = new Map(ids.map((id, index) => [id, index]));

    return (await this.byNumbers(ids)).map((i) => this.toItem(i, 'backlog')).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  async children(id: number): Promise<WorkItem[]> {
    const found: WorkItem[] = [];
    const seen = new Set([id]);
    let pending = await this.byNumbers([id]);
    for (let depth = 0; depth < MAX_DEPTH && pending.length; depth++) {
      const next = [...new Set(pending.flatMap((i) => i.children?.nodes.map((c) => c.number) ?? []))].filter((n) => !seen.has(n));
      next.forEach((n) => seen.add(n));
      pending = await this.byNumbers(next);
      found.push(...pending.map((i) => this.toItem(i, 'backlog')));
    }

    return sortByRank(found);
  }

  async states(): Promise<WorkItemState[]> {
    return (await this.teamInfo()).states.map((s) => ({ name: s.name, category: categoryOf(s.type) }));
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const input: Record<string, unknown> = {};
    if (fields.state) {
      const target = fields.state.toLowerCase();
      const state = (await this.teamInfo()).states.find((s) => s.name.toLowerCase() === target);
      if (!state) {
        throw new Error(`Linear team ${this.teamKey} has no state "${fields.state}"`);
      }
      input.stateId = state.id;
    }
    if (fields.assignee !== undefined) {
      input.assigneeId = fields.assignee ? await this.userId(fields.assignee) : null;
    }
    if (fields.originalEstimate !== undefined) {
      const estimate = Number(fields.originalEstimate);
      if (fields.originalEstimate === '') {
        input.estimate = null;
      } else if (Number.isFinite(estimate)) {
        input.estimate = Math.round(estimate);
      }
    }
    if (fields.title) {
      input.title = fields.title;
    }
    if (fields.description !== undefined) {
      input.description = htmlToText(fields.description);
    }
    if (Object.keys(input).length) {
      const r = await this.gql<{ issueUpdate: { success: boolean } }>(
        'mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
        {
          id: this.identifier(id),
          input,
        },
      );
      if (!r.issueUpdate.success) {
        throw new Error(`Linear did not update ${this.identifier(id)}`);
      }
    }

    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const [team, p] = await Promise.all([
      this.teamInfo(),
      this.gql<{ issue: { id: string; cycle?: { id: string } | null } }>('query($id: String!) { issue(id: $id) { id cycle { id } } }', {
        id: this.identifier(parent.id),
      }),
    ]);
    const estimate = fields.originalEstimate ? Number(fields.originalEstimate) : NaN;
    const r = await this.gql<{ issueCreate: { success: boolean; issue?: { number: number } | null } }>(
      'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { number } } }',
      {
        input: {
          teamId: team.id,
          parentId: p.issue.id,
          title: fields.title ?? '',
          description: fields.description ? htmlToText(fields.description) : undefined,
          ...(p.issue.cycle ? { cycleId: p.issue.cycle.id } : {}),
          ...(Number.isFinite(estimate) ? { estimate: Math.round(estimate) } : {}),
          ...(fields.assignee ? { assigneeId: await this.userId(fields.assignee) } : {}),
        },
      },
    );
    if (!r.issueCreate.success || !r.issueCreate.issue) {
      throw new Error(`Linear did not create the child of ${this.identifier(parent.id)}`);
    }

    return r.issueCreate.issue.number;
  }

  async comments(id: number): Promise<string[]> {
    const r = await this.gql<{ issue: { comments: Connection<{ body: string; createdAt: string }> } }>(
      'query($id: String!) { issue(id: $id) { comments(first: 250) { nodes { body createdAt } } } }',
      { id: this.identifier(id) },
    );

    return [...r.issue.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => c.body);
  }

  async addComment(id: number, html: string): Promise<void> {
    const issueId = await this.issueId(id);
    await this.gql('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId, body: htmlToText(html) } });
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const r = await this.gql<{ issue: { attachments: Connection<{ url: string; title?: string | null; sourceType?: string | null }> } }>(
      'query($id: String!) { issue(id: $id) { attachments(first: 100) { nodes { url title sourceType } } } }',
      { id: this.identifier(id) },
    );

    return r.issue.attachments.nodes.map((a) => ({ kind: linkKind(a.url, a.sourceType, a.title), url: a.url }));
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    await this.gql(
      'mutation($issueId: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issueId, url: $url, title: $title) { success } }',
      {
        issueId: await this.issueId(id),
        url,
        title: comment || url,
      },
    );

    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    const team = await this.teamInfo();
    const r = await this.gql<{ team: { members: Connection<LinearUser> } }>(
      'query($id: String!) { team(id: $id) { members(first: 250) { nodes { id name email active } } } }',
      { id: team.id },
    );

    return r.team.members.nodes
      .filter((m) => m.active !== false && m.email)
      .map((m) => ({ name: m.name, email: m.email ?? '', id: m.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const r = await this.gql<{ viewer: LinearUser }>('query { viewer { id name email } }');

    return r.viewer ? { name: r.viewer.name, email: r.viewer.email ?? '', id: r.viewer.id } : undefined;
  }

  private async issueId(id: number): Promise<string> {
    return (await this.gql<{ issue: { id: string } }>('query($id: String!) { issue(id: $id) { id } }', { id: this.identifier(id) })).issue.id;
  }

  private async userId(email: string): Promise<string> {
    const r = await this.gql<{ viewer: LinearUser; users: Connection<LinearUser> }>(
      'query($email: String!) { viewer { id email } users(filter: { email: { eq: $email } }) { nodes { id email } } }',
      { email },
    );
    if (r.viewer.email?.toLowerCase() === email.toLowerCase()) {
      return r.viewer.id;
    }
    const user = r.users.nodes[0];
    if (!user) {
      throw new Error(`Linear has no user ${email}`);
    }

    return user.id;
  }

  private async byNumbers(numbers: number[]): Promise<LinearIssue[]> {
    const found: LinearIssue[] = [];
    const unique = [...new Set(numbers)];
    for (let i = 0; i < unique.length; i += PAGE) {
      const r = await this.gql<{ issues: Connection<LinearIssue> }>(
        `query($key: String!, $numbers: [Float!]) { issues(first: ${PAGE}, filter: { team: { key: { eq: $key } }, number: { in: $numbers } }) { nodes { ${ISSUE_FIELDS} } } }`,
        { key: this.teamKey, numbers: unique.slice(i, i + PAGE) },
      );
      found.push(...r.issues.nodes);
    }

    return found;
  }

  /** Follows the cursor of the connection found at `root` (cycle.issues or issues). */
  private async paginate(root: 'cycle' | 'issues', query: string, variables: Record<string, unknown>): Promise<LinearIssue[]> {
    const all: LinearIssue[] = [];
    let after: string | undefined;
    do {
      const data = await this.gql<{ cycle?: { issues: Connection<LinearIssue> } | null; issues?: Connection<LinearIssue> }>(query, { ...variables, after });
      const conn = root === 'cycle' ? data.cycle?.issues : data.issues;
      all.push(...(conn?.nodes ?? []));
      after = conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? undefined) : undefined;
    } while (after && all.length < MAX_ITEMS);

    return all.slice(0, MAX_ITEMS);
  }

  private toItem(issue: LinearIssue, source: WorkItemSource): WorkItem {
    const labels = (issue.labels?.nodes ?? []).map((l) => l.name.toLowerCase());
    const type = issue.parent ? 'Task' : labels.includes('bug') ? 'Bug' : 'User Story';

    return {
      id: issue.number,
      key: issue.identifier,
      type,
      title: issue.title,
      state: issue.state?.name ?? '',
      iterationPath: issue.cycle ? issue.cycle.name || `Cycle ${issue.cycle.number}` : undefined,
      parentId: issue.parent?.number,
      description: issue.description ?? undefined,
      originalEstimate: issue.estimate ?? undefined,
      assignedTo: issue.assignee ? { name: issue.assignee.name, email: issue.assignee.email ?? undefined } : undefined,
      rank: issue.sortOrder ?? undefined,
      url: issue.url,
      source,
    };
  }

  private async iterations(): Promise<Iteration[]> {
    const team = await this.teamInfo();
    const r = await this.gql<{
      team: { activeCycle?: { id: string } | null; cycles: Connection<{ id: string; name?: string | null; number: number; startsAt: string; endsAt: string }> };
    }>('query($id: String!) { team(id: $id) { activeCycle { id } cycles(first: 100) { nodes { id name number startsAt endsAt } } } }', { id: team.id });
    const now = new Date().toISOString();
    const cycles = [...r.team.cycles.nodes].sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(-CYCLES);

    return cycles.map((c) => ({
      id: c.id,
      name: c.name || `Cycle ${c.number}`,
      path: c.name || `Cycle ${c.number}`,
      timeFrame: c.id === r.team.activeCycle?.id ? 'current' : c.endsAt < now ? 'past' : 'future',
      startDate: c.startsAt,
      finishDate: c.endsAt,
    }));
  }
}

function linkKind(url: string, sourceType?: string | null, title?: string | null): string {
  if (/\/pull\/\d+/.test(url)) {
    return 'GitHub Pull Request';
  }
  if (/\/merge_requests\/\d+/.test(url)) {
    return 'Merge Request';
  }

  return sourceType || title || 'Hyperlink';
}
