import { secrets } from '../../settings.js';
import { execText } from '../../util.js';
import type { TrackerArea } from '../../settings.js';
import { type ArtifactLink, type Iteration, type WorkItemState, buildBacklogWiql, isOpenState, parseArtifactLinks, parseHyperlinks, parseStates, parseWorkItems, sameUrl, sortByRank } from './parse.js';
import type { TeamMember, WorkItem, WorkItemSnapshot, WorkItemSource, WorkItemViewKind } from '../types.js';

const API = 'api-version=7.1';
const PREVIEW = 'api-version=7.1-preview.1';
const COMMENTS = 'api-version=7.1-preview.4';
// Azure DevOps resource id for Entra tokens.
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const FIELDS = [
  'System.Id',
  'System.WorkItemType',
  'System.Title',
  'System.State',
  'System.IterationPath',
  'System.AreaPath',
  'System.Parent',
  'System.AssignedTo',
  'System.Description',
  'Microsoft.VSTS.Common.AcceptanceCriteria',
  'Microsoft.VSTS.Scheduling.OriginalEstimate',
  'Microsoft.VSTS.Scheduling.RemainingWork',
  'Microsoft.VSTS.Scheduling.CompletedWork',
  'Microsoft.VSTS.Common.BacklogPriority',
  'Microsoft.VSTS.Common.StackRank',
];

let cachedToken: { value: string; until: number } | undefined;

/** Your Azure sign-in (Entra token) or the Azure DevOps PAT saved in Settings. */
export async function authHeader(): Promise<string> {
  const pat = secrets.get('ado.pat');
  if (pat) {
    return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
  }
  return `Bearer ${await entraToken()}`;
}

/** Token accepted as a password by Azure DevOps services such as Azure Artifacts feeds. */
export async function adoAccessToken(): Promise<string> {
  return secrets.get('ado.pat') ?? (await entraToken());
}

async function entraToken(): Promise<string> {
  if (!cachedToken || cachedToken.until < Date.now()) {
    const r = await execText('az', ['account', 'get-access-token', '--resource', ADO_RESOURCE, '--query', '[accessToken,expiresOn]', '-o', 'tsv'], { timeoutMs: 30_000 });
    const [token, expires] = r.stdout.trim().split(/\r?\n/);
    if (r.code !== 0 || !token) {
      throw new Error(`No Azure DevOps token: sign in with Microsoft (or save a PAT in Settings). ${r.stderr.trim().slice(0, 200)}`);
    }
    const expiry = Date.parse(expires ?? '') || Date.now() + 30 * 60_000;
    cachedToken = { value: token, until: expiry - 5 * 60_000 };
  }
  return cachedToken.value;
}

export class AdoRestClient {
  private readonly org: string;

  constructor(private readonly area: TrackerArea) {
    this.org = `https://dev.azure.com/${encodeURIComponent(area.organization)}`;
  }

  private get project(): string {
    return encodeURIComponent(this.area.project);
  }

  private get team(): string {
    return encodeURIComponent(this.area.team);
  }

  async request<T>(url: string, init: { method?: string; body?: unknown; contentType?: string } = {}): Promise<T> {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: { Authorization: await authHeader(), Accept: 'application/json', ...(init.body !== undefined ? { 'Content-Type': init.contentType ?? 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(60_000),
      redirect: 'manual',
    });
    if (res.status === 203 || res.status === 302) {
      throw new Error('Azure DevOps rejected the credentials (sign in with Microsoft again or check the PAT).');
    }
    if (!res.ok) {
      throw new Error(`Azure DevOps ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  async iterations(): Promise<Iteration[]> {
    const r = await this.request<{ value: { id: string; name: string; path?: string; attributes?: { startDate?: string; finishDate?: string; timeFrame?: string } }[] }>(
      `${this.org}/${this.project}/${this.team}/_apis/work/teamsettings/iterations?${API}`,
    );
    return r.value.map((i) => ({ id: i.id, name: i.name, path: i.path, timeFrame: i.attributes?.timeFrame?.toLowerCase(), startDate: i.attributes?.startDate, finishDate: i.attributes?.finishDate }));
  }

  /** Daily sum of the Remaining Work of the sprint's tasks, from Azure DevOps Analytics (the data of the board's burndown). */
  async burndown(iteration: Iteration): Promise<{ date: string; remaining: number }[]> {
    if (!iteration.path || !iteration.startDate) {
      return [];
    }
    const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;
    const dateSk = (iso: string): string => iso.slice(0, 10).replace(/-/g, '');
    const today = new Date().toISOString();
    const end = iteration.finishDate && iteration.finishDate < today ? iteration.finishDate : today;
    const filters = [
      `Iteration/IterationPath eq ${quote(iteration.path)}`,
      `WorkItemType eq 'Task'`,
      `State ne 'Removed'`,
      `DateSK ge ${dateSk(iteration.startDate)}`,
      `DateSK le ${dateSk(end)}`,
      ...(this.area.areaPath ? [`startswith(Area/AreaPath,${quote(this.area.areaPath)})`] : []),
    ];
    const apply = `filter(${filters.join(' and ')})/groupby((DateSK),aggregate(RemainingWork with sum as Remaining))`;
    const r = await this.request<{ value: { DateSK: number; Remaining: number | null }[] }>(
      `https://analytics.dev.azure.com/${encodeURIComponent(this.area.organization)}/${this.project}/_odata/v4.0-preview/WorkItemSnapshot?$apply=${encodeURIComponent(apply)}&$orderby=DateSK`,
    );
    return r.value.map((v) => {
      const d = String(v.DateSK);
      return { date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, remaining: v.Remaining ?? 0 };
    });
  }

  async iterationIds(iterationId: string): Promise<number[]> {
    const r = await this.request<{ workItemRelations: { target?: { id: number } }[] }>(
      `${this.org}/${this.project}/${this.team}/_apis/work/teamsettings/iterations/${encodeURIComponent(iterationId)}/workitems?${PREVIEW}`,
    );
    return [...new Set(r.workItemRelations.map((x) => x.target?.id).filter((id): id is number => !!id))];
  }

  async backlogIds(): Promise<number[]> {
    const levels = await this.request<{ value: { id: string; name: string; type?: string }[] }>(`${this.org}/${this.project}/${this.team}/_apis/work/backlogs?${PREVIEW}`);
    const ids: number[] = [];
    for (const level of levels.value.filter((l) => l.type === 'requirement' || /stor|backlog item|requirement/i.test(l.name))) {
      const r = await this.request<{ workItems: { target: { id: number } }[] }>(`${this.org}/${this.project}/${this.team}/_apis/work/backlogs/${encodeURIComponent(level.id)}/workItems?${PREVIEW}`);
      ids.push(...r.workItems.map((w) => w.target.id));
    }
    return ids.length ? ids : this.wiqlIds(buildBacklogWiql(this.area.areaPath, this.area.workItemTypes));
  }

  /** Tasks, stories and bugs of the area by id or words of the title, most recently changed first. */
  async searchWorkItems(text: string, limit = 20): Promise<WorkItem[]> {
    const id = /^(?:ab#)?(\d+)$/i.exec(text.trim())?.[1];
    if (id) {
      return this.getBatch([Number(id)], 'backlog');
    }
    const esc = (s: string): string => s.replace(/'/g, "''");
    const types = [...new Set(['Task', ...this.area.workItemTypes])].map((t) => `'${esc(t)}'`).join(', ');
    const words = text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
      .map((w) => `[System.Title] CONTAINS '${esc(w)}'`)
      .join(' AND ');
    const area = this.area.areaPath ? `[System.AreaPath] UNDER '${esc(this.area.areaPath)}' AND ` : '';
    const ids = await this.wiqlIds(
      `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND ${area}[System.WorkItemType] IN (${types}) AND [System.State] <> 'Removed' AND ${words} ORDER BY [System.ChangedDate] DESC`,
    );
    return this.getBatch(ids.slice(0, limit), 'backlog');
  }

  async wiqlIds(query: string): Promise<number[]> {
    const r = await this.request<{ workItems?: { id: number }[] }>(`${this.org}/${this.project}/${this.team}/_apis/wit/wiql?${API}&$top=1000`, { method: 'POST', body: { query } });
    return (r.workItems ?? []).map((w) => w.id);
  }

  /** Every descendant (children, grandchildren, ...) of the given items in one tree query. */
  async descendantIds(parentIds: number[]): Promise<number[]> {
    const found = new Set<number>();
    for (let i = 0; i < parentIds.length; i += 300) {
      const list = parentIds.slice(i, i + 300).join(',');
      const r = await this.request<{ workItemRelations?: { source?: { id: number }; target?: { id: number } }[] }>(`${this.org}/${this.project}/${this.team}/_apis/wit/wiql?${API}`, {
        method: 'POST',
        body: {
          query:
            `SELECT [System.Id] FROM WorkItemLinks WHERE ([Source].[System.Id] IN (${list})) ` +
            `AND ([System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward') AND ([Target].[System.State] <> 'Removed') MODE (Recursive)`,
        },
      });
      (r.workItemRelations ?? []).forEach((x) => x.source && x.target && found.add(x.target.id));
    }
    parentIds.forEach((id) => found.delete(id));
    return [...found];
  }

  async getBatch(ids: number[], source: WorkItemSource): Promise<WorkItem[]> {
    const chunks: number[][] = [];
    for (let i = 0; i < ids.length; i += 200) {
      chunks.push(ids.slice(i, i + 200));
    }
    const results = await Promise.all(
      chunks.map((chunk) => this.request<unknown>(`${this.org}/${this.project}/_apis/wit/workitemsbatch?${API}`, { method: 'POST', body: { ids: chunk, fields: FIELDS, errorPolicy: 'omit' } })),
    );
    const items = results.flatMap((r) => parseWorkItems(r, source, this.org, this.area.project));
    const order = new Map(ids.map((id, index) => [id, index]));
    return items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  async update(id: number, fields: Record<string, string>): Promise<void> {
    await this.request(`${this.org}/${this.project}/_apis/wit/workitems/${id}?${API}`, {
      method: 'PATCH',
      contentType: 'application/json-patch+json',
      body: Object.entries(fields).map(([name, value]) => (value === '' ? { op: 'remove', path: `/fields/${name}` } : { op: 'add', path: `/fields/${name}`, value })),
    });
  }

  /** Creates a work item of the type under a parent; returns its id. */
  async createChild(parentId: number, type: string, fields: Record<string, string>): Promise<number> {
    const r = await this.request<{ id: number }>(`${this.org}/${this.project}/_apis/wit/workitems/$${encodeURIComponent(type)}?${API}`, {
      method: 'POST',
      contentType: 'application/json-patch+json',
      body: [
        ...Object.entries(fields).map(([name, value]) => ({ op: 'add', path: `/fields/${name}`, value })),
        { op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: `${this.org}/_apis/wit/workItems/${parentId}` } },
      ],
    });

    return r.id;
  }

  async states(type: string): Promise<WorkItemState[]> {
    return parseStates({ states: (await this.request<{ value: unknown[] }>(`${this.org}/${this.project}/_apis/wit/workitemtypes/${encodeURIComponent(type)}/states?${API}`)).value });
  }

  async hyperlinks(id: number): Promise<string[]> {
    return parseHyperlinks(await this.request<unknown>(`${this.org}/${this.project}/_apis/wit/workitems/${id}?${API}&$expand=relations`));
  }

  async artifactLinks(id: number): Promise<ArtifactLink[]> {
    return parseArtifactLinks(await this.request<unknown>(`${this.org}/${this.project}/_apis/wit/workitems/${id}?${API}&$expand=relations`));
  }

  async addHyperlink(id: number, url: string, comment: string): Promise<void> {
    await this.request(`${this.org}/${this.project}/_apis/wit/workitems/${id}?${API}`, {
      method: 'PATCH',
      contentType: 'application/json-patch+json',
      body: [{ op: 'add', path: '/relations/-', value: { rel: 'Hyperlink', url, attributes: { comment } } }],
    });
  }

  /** Texts of the work item's comments (deleted comments excluded). */
  async comments(id: number): Promise<string[]> {
    const r = await this.request<{ comments?: { text?: string }[] }>(`${this.org}/${this.project}/_apis/wit/workItems/${id}/comments?${COMMENTS}&$top=200`);
    return (r.comments ?? []).map((c) => c.text ?? '');
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.request(`${this.org}/${this.project}/_apis/wit/workItems/${id}/comments?${COMMENTS}`, { method: 'POST', body: { text: html } });
  }

  async teamMembers(): Promise<TeamMember[]> {
    const r = await this.request<{ value: { identity: { displayName: string; uniqueName: string; id?: string; isContainer?: boolean } }[] }>(
      `${this.org}/_apis/projects/${this.project}/teams/${this.team}/members?${API}&$top=500`,
    );
    return r.value
      .filter((m) => !m.identity.isContainer)
      .map((m) => ({ name: m.identity.displayName, email: m.identity.uniqueName, id: m.identity.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Organizations the signed-in user belongs to. */
  async organizations(): Promise<string[]> {
    const me = await this.request<{ id: string }>(`https://app.vssps.visualstudio.com/_apis/profile/profiles/me?${API}`);
    const r = await this.request<{ value: { accountName: string }[] }>(`https://app.vssps.visualstudio.com/_apis/accounts?memberId=${encodeURIComponent(me.id)}&${API}`);
    return r.value.map((a) => a.accountName).sort((a, b) => a.localeCompare(b));
  }

  async projects(): Promise<string[]> {
    const r = await this.request<{ value: { name: string }[] }>(`${this.org}/_apis/projects?${API}&$top=1000`);
    return r.value.map((p) => p.name).sort((a, b) => a.localeCompare(b));
  }

  async teams(): Promise<string[]> {
    const r = await this.request<{ value: { name: string }[] }>(`${this.org}/_apis/projects/${this.project}/teams?${API}&$top=1000`);
    return r.value.map((t) => t.name).sort((a, b) => a.localeCompare(b));
  }

  /** The team's area paths (its default first), the work item types of its backlogs and the Task states. */
  async teamOptions(): Promise<{ project: string; team: string; areaPaths: string[]; defaultAreaPath?: string; workItemTypes: string[]; taskStates: string[] }> {
    const [fields, backlogs, taskStates] = await Promise.all([
      this.request<{ defaultValue?: string; values?: { value: string }[] }>(`${this.org}/${this.project}/${this.team}/_apis/work/teamsettings/teamfieldvalues?${API}`),
      this.request<{ value: { type?: string; workItemTypes?: { name: string }[] }[] }>(`${this.org}/${this.project}/${this.team}/_apis/work/backlogs?${PREVIEW}`),
      this.states('Task').catch(() => []),
    ]);
    const areaPaths = (fields.values ?? []).map((v) => v.value);
    return {
      project: this.area.project,
      team: this.area.team,
      areaPaths: fields.defaultValue ? [fields.defaultValue, ...areaPaths.filter((p) => p !== fields.defaultValue)] : areaPaths,
      defaultAreaPath: fields.defaultValue,
      workItemTypes: [...new Set(backlogs.value.filter((b) => b.type !== 'portfolio').flatMap((b) => (b.workItemTypes ?? []).map((t) => t.name)))],
      taskStates: taskStates.map((s) => s.name),
    };
  }

  /** Active users of the organization whose name or e-mail starts with the text, like the Azure DevOps people picker. */
  async searchPeople(text: string): Promise<TeamMember[]> {
    const r = await this.request<{ results?: { identities?: { displayName?: string; mail?: string; signInAddress?: string; active?: boolean; localId?: string }[] }[] }>(
      `${this.org}/_apis/IdentityPicker/Identities?${PREVIEW}`,
      {
        method: 'POST',
        body: { query: text, identityTypes: ['user'], operationScopes: ['ims', 'source'], options: { MinResults: 10, MaxResults: 20 }, properties: ['DisplayName', 'Mail', 'SignInAddress', 'Active'] },
      },
    );
    return (r.results?.[0]?.identities ?? [])
      .filter((i) => i.active !== false && i.displayName && (i.mail || i.signInAddress))
      .map((i) => ({ name: i.displayName!, email: (i.mail || i.signInAddress)!, id: i.localId }));
  }

  async me(): Promise<TeamMember | undefined> {
    const r = await this.request<{ authenticatedUser?: { providerDisplayName?: string; id?: string; properties?: { Account?: { $value?: string } } } }>(`${this.org}/_apis/connectionData`);
    const u = r.authenticatedUser;
    return u?.providerDisplayName ? { name: u.providerDisplayName, email: u.properties?.Account?.$value ?? '', id: u.id } : undefined;
  }
}

/** Same results as the MCP-based WorkItemService, with a handful of REST calls. */
export class RestWorkItemService {
  constructor(
    private readonly rest: AdoRestClient,
    private readonly area: TrackerArea,
  ) {}

  async load(view: WorkItemViewKind = 'sprint', iterationId?: string): Promise<WorkItemSnapshot> {
    const iterations = await this.rest.iterations();
    const current = iterations.find((i) => i.timeFrame === 'current');
    const iteration = view === 'sprint' ? (iterationId ? iterations.find((i) => i.id === iterationId) : current) : undefined;
    if (view === 'sprint' && iterationId && !iteration) {
      throw new Error(`Sprint ${iterationId} is not one of the team's iterations`);
    }
    const rootIds = view === 'sprint' ? (iteration ? await this.rest.iterationIds(iteration.id) : []) : await this.rest.backlogIds();
    const childIds = rootIds.length ? await this.rest.descendantIds(rootIds) : [];
    const [roots, children] = await Promise.all([this.rest.getBatch(rootIds, view === 'sprint' ? 'sprint' : 'backlog'), this.rest.getBatch(childIds, 'backlog')]);
    const types = new Set(this.area.workItemTypes.map((t) => t.toLowerCase()));
    const kept = roots.filter((w) => w.state.toLowerCase() !== 'removed' && (view === 'sprint' || (isOpenState(w.state) && types.has(w.type.toLowerCase()))));
    const known = new Set([...kept, ...children].map((w) => w.id));
    const missing = view === 'sprint' ? [...new Set(kept.map((w) => w.parentId).filter((p): p is number => !!p && !known.has(p)))] : [];
    const parents = missing.length ? (await this.rest.getBatch(missing, 'backlog')).map((p) => ({ ...p, context: true })) : [];
    return {
      team: { project: this.area.project, team: this.area.team, areaPath: this.area.areaPath, currentIterationPath: current?.path, currentIterationName: current?.name },
      view,
      iteration,
      iterations,
      items: sortByRank([...parents, ...kept, ...children.filter((c) => c.state.toLowerCase() !== 'removed')]),
      source: 'rest',
    };
  }

  states(type: string): Promise<WorkItemState[]> {
    return this.rest.states(type);
  }

  async update(id: number, fields: Record<string, string>): Promise<WorkItem | undefined> {
    await this.rest.update(id, fields);
    return (await this.rest.getBatch([id], 'backlog'))[0];
  }

  async children(id: number): Promise<WorkItem[]> {
    return sortByRank(await this.rest.getBatch(await this.rest.descendantIds([id]), 'backlog'));
  }

  items(ids: number[]): Promise<WorkItem[]> {
    return this.rest.getBatch(ids, 'backlog');
  }

  comments(id: number): Promise<string[]> {
    return this.rest.comments(id);
  }

  addComment(id: number, html: string): Promise<void> {
    return this.rest.addComment(id, html);
  }

  /** Adds the Hyperlink relation unless the work item already has it; returns whether it was added. */
  async addHyperlink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.rest.hyperlinks(id)).some((u) => sameUrl(u, url))) {
      return false;
    }
    await this.rest.addHyperlink(id, url, comment);
    return true;
  }
}
