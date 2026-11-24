import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { upstream } from '../../mcp/upstream.js';
import type { McpToolInfo } from '../../mcp/types.js';
import { settings } from '../../settings.js';
import { type ArtifactLink, type Iteration, type WorkItemState, asArray, buildBacklogWiql, extractIds, isOpenState, parseArtifactLinks, parseHyperlinks, parseIterations, parseStates, parseWorkItems, pickCurrentIteration, sameUrl, sortByRank } from './parse.js';
import type { WorkItem, WorkItemSnapshot, WorkItemSource, WorkItemViewKind } from '../types.js';
import type { TrackerArea } from '../../settings.js';

/** The configured Azure DevOps MCP server: the "ado.server" setting, else the first azure-devops catalog server. */
export function adoServerName(): string | undefined {
  const configured = settings.get<string | null>('ado.server', null);
  if (configured && upstream.config(configured)) {
    return configured;
  }
  return upstream.names().find((n) => {
    const c = upstream.config(n);
    return c?.enabled && (c.catalogId === 'azure-devops' || (c.args ?? []).some((a) => a.includes('@azure-devops/mcp')));
  });
}

function extractText(result: CallToolResult): string {
  return (result.content ?? []).flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n');
}

/** The ADO MCP server wraps results as `<<id>> [UNTRUSTED ...] <<id>>\n...\n<</id>>`; returns the inner bodies. */
export function unwrapEnvelopes(text: string): string[] {
  const bodies = [...text.matchAll(/<<([0-9a-f]{8,})>>[^\n]*\r?\n([\s\S]*?)<<\/\1>>/g)].map((m) => m[2].trim());
  return bodies.length > 0 ? bodies : [text.trim()];
}

export function parseJsonLoose(text: string): unknown {
  const bodies = unwrapEnvelopes(text);
  for (const body of bodies) {
    try {
      return JSON.parse(body);
    } catch {
      continue;
    }
  }
  return bodies.join('\n');
}

/** Comment texts from a `list_comments` result, whatever its exact shape; plain text when it is not JSON. */
export function commentTexts(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return [raw];
  }
  const texts: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.text === 'string' && o.isDeleted !== true) {
        texts.push(o.text);
      }
      Object.entries(o).forEach(([k, x]) => k !== 'text' && walk(x));
    }
  };
  walk(raw);
  return texts;
}

const ARG_ALIASES: Record<string, string[]> = {
  project: ['project', 'projectId', 'projectName'],
  team: ['team', 'teamId', 'teamName'],
  iterationId: ['iterationId', 'iteration_id', 'iteration'],
  backlogId: ['backlogId', 'backlogLevelId', 'backlogLevel', 'levelId'],
  ids: ['ids', 'workItemIds', 'workItemIDs'],
  id: ['id', 'workItemId'],
  wiql: ['wiql', 'query'],
};

function mapArgs(tool: McpToolInfo, args: Record<string, unknown>): Record<string, unknown> {
  const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties;
  if (!props) {
    return args;
  }
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) {
      continue;
    }
    const target = [key, ...(ARG_ALIASES[key] ?? [])].find((c) => c in props);
    if (target) {
      mapped[target] = value;
    }
  }
  return mapped;
}

/** Resolves consolidated dispatcher tools (`wit_work_item` + `action`) or legacy flat tools (`wit_work_item_get`). */
export function resolveOp(tools: McpToolInfo[], group: string, action: string, args: Record<string, unknown>): { tool: McpToolInfo; args: Record<string, unknown> } | undefined {
  const dispatcher = tools.find((t) => t.name === group && 'action' in (((t.inputSchema as { properties?: object }).properties ?? {}) as object));
  if (dispatcher) {
    return { tool: dispatcher, args: { action, ...mapArgs(dispatcher, args) } };
  }
  const legacy = tools.find((t) => [`${group}_${action}`, `${group}_by_${action}`].includes(t.name));
  return legacy ? { tool: legacy, args: mapArgs(legacy, args) } : undefined;
}

export class AdoClient {
  constructor(private readonly server: string) {}

  async callOp<T = unknown>(group: string, action: string, args: Record<string, unknown>): Promise<T> {
    if (upstream.status(this.server)?.state !== 'connected') {
      await upstream.connect(this.server);
    }
    const tools = upstream.visibleTools(this.server);
    const resolved = resolveOp(tools, group, action, args);
    if (!resolved) {
      throw new Error(`No ADO MCP tool for ${group}/${action}. Is "${this.server}" connected?`);
    }
    const result = await upstream.callTool(this.server, resolved.tool.name, resolved.args, 'workitems');
    const text = extractText(result);
    if (result.isError) {
      throw new Error(`ADO tool ${resolved.tool.name} failed: ${text}`);
    }
    return parseJsonLoose(text) as T;
  }
}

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

export class WorkItemService {
  private readonly orgUrl: string;

  constructor(
    private readonly ado: AdoClient,
    private readonly area: TrackerArea,
  ) {
    this.orgUrl = `https://dev.azure.com/${area.organization}`;
  }

  async load(view: WorkItemViewKind = 'sprint', iterationId?: string): Promise<WorkItemSnapshot> {
    const iterations = await this.iterations();
    const current = pickCurrentIteration(iterations) ?? (iterations.length === 1 ? iterations[0] : undefined);
    const iteration = view === 'sprint' ? (iterationId ? iterations.find((i) => i.id === iterationId) : current) : undefined;
    if (view === 'sprint' && iterationId && !iteration) {
      throw new Error(`Sprint ${iterationId} is not one of the team's iterations`);
    }
    const roots = view === 'sprint' ? (iteration ? await this.sprintItems(iteration) : []) : await this.backlogItems();
    const known = new Set(roots.map((w) => w.id));
    const children = await this.descendants(roots, 2);
    children.forEach((c) => known.add(c.id));
    // Sprint tasks whose story is not in the sprint: load the story for context so the tree stays readable.
    const missingParents = view === 'sprint' ? [...new Set(roots.map((w) => w.parentId).filter((p): p is number => !!p && !known.has(p)))] : [];
    const parents = missingParents.length ? (await this.hydrate(missingParents, 'backlog')).map((p) => ({ ...p, context: true })) : [];
    return {
      team: { project: this.area.project, team: this.area.team, areaPath: this.area.areaPath, currentIterationPath: current?.path, currentIterationName: current?.name },
      view,
      iteration,
      iterations,
      items: sortByRank([...parents, ...roots, ...children]),
      source: 'mcp',
    };
  }

  async iterations(): Promise<Iteration[]> {
    const iterations = parseIterations(await this.ado.callOp('work', 'list_team_iterations', { project: this.area.project, team: this.area.team }));
    if (iterations.some((i) => i.timeFrame === 'current')) {
      return iterations;
    }
    const current = parseIterations(await this.ado.callOp('work', 'list_team_iterations', { project: this.area.project, team: this.area.team, timeframe: 'current' }))[0];
    return iterations.map((i) => (i.id === current?.id ? { ...i, timeFrame: 'current' } : i));
  }

  private readonly stateCache = new Map<string, WorkItemState[]>();

  async states(type: string): Promise<WorkItemState[]> {
    const cached = this.stateCache.get(type);
    if (cached) {
      return cached;
    }
    const states = parseStates(await this.ado.callOp('wit_work_item', 'get_type', { project: this.area.project, workItemType: type }));
    this.stateCache.set(type, states);
    return states;
  }

  async update(id: number, fields: Record<string, string>): Promise<WorkItem | undefined> {
    await this.ado.callOp('wit_work_item_write', 'update', {
      project: this.area.project,
      id,
      updates: Object.entries(fields).map(([name, value]) => (value === '' ? { op: 'remove', path: `/fields/${name}` } : { op: 'add', path: `/fields/${name}`, value })),
    });
    return this.getWorkItem(id);
  }

  async getWorkItem(id: number): Promise<WorkItem | undefined> {
    return (await this.hydrate([id], 'backlog'))[0];
  }

  getWorkItems(ids: number[]): Promise<WorkItem[]> {
    return this.hydrate(ids, 'backlog');
  }

  async getChildren(parentId: number): Promise<WorkItem[]> {
    const raw = await this.wiql(`SELECT [System.Id] FROM WorkItems WHERE [System.Parent] = ${Math.trunc(parentId)}`, 200);
    return sortByRank(await this.hydrate(extractIds(raw), 'backlog'));
  }

  async getArtifactLinks(id: number): Promise<ArtifactLink[]> {
    try {
      return parseArtifactLinks(await this.ado.callOp('wit_work_item', 'get', { project: this.area.project, id, expand: 'Relations' }));
    } catch {
      return [];
    }
  }

  async comments(id: number): Promise<string[]> {
    return commentTexts(await this.ado.callOp('wit_work_item', 'list_comments', { project: this.area.project, workItemId: id, top: 200 }));
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.ado.callOp('wit_work_item_comment_write', 'add', { project: this.area.project, workItemId: id, text: html, format: 'Html' });
  }

  /** Adds the Hyperlink relation unless the work item already has it; returns whether it was added. */
  async addHyperlink(id: number, url: string, comment: string): Promise<boolean> {
    const raw = await this.ado.callOp('wit_work_item', 'get', { project: this.area.project, id, expand: 'Relations' });
    if (parseHyperlinks(raw).some((u) => sameUrl(u, url))) {
      return false;
    }
    await this.ado.callOp('wit_work_item_write', 'update', {
      project: this.area.project,
      id,
      updates: [{ op: 'add', path: '/relations/-', value: { rel: 'Hyperlink', url, attributes: { comment } } }],
    });
    return true;
  }

  private wiql(wiql: string, top: number): Promise<unknown> {
    return this.ado.callOp('wit_query', 'wiql', { project: this.area.project, team: this.area.team, wiql, top, responseType: 'ids' });
  }

  /** Children (and their children, up to `depth` levels) of the given items, in every state. */
  private async descendants(parents: WorkItem[], depth: number): Promise<WorkItem[]> {
    const known = new Set(parents.map((p) => p.id));
    const found: WorkItem[] = [];
    let level = parents;
    try {
      for (let d = 0; d < depth && level.length; d++) {
        const ids = new Set<number>();
        for (let i = 0; i < level.length; i += 50) {
          const list = level.slice(i, i + 50).map((p) => p.id).join(', ');
          extractIds(await this.wiql(`SELECT [System.Id] FROM WorkItems WHERE [System.Parent] IN (${list}) AND [System.State] <> 'Removed'`, 500)).forEach((id) => !known.has(id) && ids.add(id));
        }
        ids.forEach((id) => known.add(id));
        level = await this.hydrate([...ids], 'backlog');
        found.push(...level);
      }
    } catch {
      // Children are a convenience; the main list still loads.
    }
    return found;
  }

  private async sprintItems(iteration: Iteration): Promise<WorkItem[]> {
    const raw = await this.ado.callOp('wit_work_item', 'list_for_iteration', { project: this.area.project, team: this.area.team, iterationId: iteration.id });
    return (await this.hydrate(extractIds(raw), 'sprint')).filter((w) => w.state.toLowerCase() !== 'removed');
  }

  private async backlogItems(): Promise<WorkItem[]> {
    let ids: number[] = [];
    try {
      const levels = asArray(await this.ado.callOp('wit_backlog', 'list', { project: this.area.project, team: this.area.team })) as Record<string, unknown>[];
      for (const level of levels.filter((l) => l.type === 'requirement' || /stor|backlog item|requirement/i.test(String(l.name)))) {
        ids.push(...extractIds(await this.ado.callOp('wit_backlog', 'list_work_items', { project: this.area.project, team: this.area.team, backlogId: level.id })));
      }
    } catch {
      ids = [];
    }
    if (ids.length === 0) {
      ids = extractIds(await this.wiql(buildBacklogWiql(this.area.areaPath, this.area.workItemTypes), 200));
    }
    return this.filter(await this.hydrate(ids, 'backlog'));
  }

  private async hydrate(ids: number[], source: WorkItemSource): Promise<WorkItem[]> {
    const result: WorkItem[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const raw = await this.ado.callOp('wit_work_item', 'get_batch', { project: this.area.project, ids: ids.slice(i, i + 100), fields: FIELDS });
      result.push(...parseWorkItems(raw, source, this.orgUrl, this.area.project));
    }
    const order = new Map(ids.map((id, index) => [id, index]));
    return result.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  private filter(items: WorkItem[]): WorkItem[] {
    const types = new Set(this.area.workItemTypes.map((t) => t.toLowerCase()));
    return items.filter((w) => isOpenState(w.state) && types.has(w.type.toLowerCase()));
  }
}
