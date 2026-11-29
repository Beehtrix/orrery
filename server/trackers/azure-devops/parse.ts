import { parseAssignee } from '../assignment.js';
import type { ArtifactLink, Iteration, WorkItem, WorkItemSource, WorkItemState } from '../types.js';

export type { ArtifactLink, Iteration, WorkItemState } from '../types.js';
export { isOpenState, sameUrl, sortByRank } from '../common.js';

/** MCP tools return arrays at the root or wrapped in `value`, `workItems`, `items`, `iterations`, `workItemRelations`. */
export function asArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (raw && typeof raw === 'object') {
    for (const key of ['value', 'workItems', 'items', 'iterations', 'backlogs', 'workItemRelations', 'results']) {
      const inner = (raw as Record<string, unknown>)[key];
      if (Array.isArray(inner)) {
        return inner;
      }
    }
  }
  return [];
}

const TIME_FRAMES = ['past', 'current', 'future'];

export function parseIterations(raw: unknown): Iteration[] {
  return asArray(raw).flatMap((entry) => {
    const e = entry as Record<string, unknown>;
    if (!e || e.id === undefined) {
      return [];
    }
    const attrs = (e.attributes ?? {}) as Record<string, unknown>;
    const frame = attrs.timeFrame ?? e.timeFrame;
    return [
      {
        id: String(e.id),
        name: String(e.name ?? ''),
        path: typeof e.path === 'string' ? e.path : undefined,
        timeFrame: typeof frame === 'number' ? TIME_FRAMES[frame] : String(frame ?? '').toLowerCase() || undefined,
        startDate: typeof attrs.startDate === 'string' ? attrs.startDate : undefined,
        finishDate: typeof attrs.finishDate === 'string' ? attrs.finishDate : undefined,
      },
    ];
  });
}

export function pickCurrentIteration(iterations: Iteration[]): Iteration | undefined {
  return iterations.find((i) => i.timeFrame === 'current');
}

export function extractIds(raw: unknown): number[] {
  const ids = new Set<number>();
  for (const entry of asArray(raw)) {
    const e = entry as Record<string, unknown>;
    const direct = typeof entry === 'number' ? entry : (e?.id ?? (e?.target as Record<string, unknown> | undefined)?.id);
    const n = Number(direct);
    if (Number.isInteger(n) && n > 0) {
      ids.add(n);
    }
  }
  return [...ids];
}

/** Returns work items having fields; refs with only an id are skipped (caller hydrates them). */
export function parseWorkItems(raw: unknown, source: WorkItemSource, orgUrl: string, project: string): WorkItem[] {
  return asArray(raw).flatMap((entry) => {
    const e = entry as Record<string, unknown>;
    const fields = e?.fields as Record<string, unknown> | undefined;
    const id = Number(e?.id);
    if (!fields || !Number.isInteger(id)) {
      return [];
    }
    const str = (name: string): string | undefined => {
      const v = fields[name];
      return typeof v === 'string' ? v : undefined;
    };
    const parent = Number(fields['System.Parent']);
    const hours = (name: string): number | undefined => (typeof fields[name] === 'number' ? (fields[name] as number) : undefined);
    return [
      {
        id,
        key: `AB#${id}`,
        type: str('System.WorkItemType') ?? 'Work Item',
        title: str('System.Title') ?? `#${id}`,
        state: str('System.State') ?? '',
        iterationPath: str('System.IterationPath'),
        areaPath: str('System.AreaPath'),
        parentId: Number.isInteger(parent) && parent > 0 ? parent : undefined,
        description: str('System.Description'),
        acceptanceCriteria: str('Microsoft.VSTS.Common.AcceptanceCriteria'),
        originalEstimate: hours('Microsoft.VSTS.Scheduling.OriginalEstimate'),
        remainingWork: hours('Microsoft.VSTS.Scheduling.RemainingWork'),
        completedWork: hours('Microsoft.VSTS.Scheduling.CompletedWork'),
        assignedTo: parseAssignee(fields['System.AssignedTo']),
        rank: hours('Microsoft.VSTS.Common.BacklogPriority') ?? hours('Microsoft.VSTS.Common.StackRank'),
        url: workItemUrl(orgUrl, project, id),
        source,
      },
    ];
  });
}

/** Pull requests, commits and branches attached to a work item (relations of type ArtifactLink). */
export function parseArtifactLinks(raw: unknown): ArtifactLink[] {
  const relations = (raw as { relations?: unknown } | undefined)?.relations;
  if (!Array.isArray(relations)) {
    return [];
  }
  return relations.flatMap((entry) => {
    const r = entry as { rel?: unknown; url?: unknown; attributes?: { name?: unknown } };
    if (r?.rel !== 'ArtifactLink' || typeof r.url !== 'string') {
      return [];
    }
    let url = r.url;
    try {
      url = decodeURIComponent(r.url);
    } catch {
      // keep the raw url
    }
    return [{ kind: typeof r.attributes?.name === 'string' ? r.attributes.name : 'Artifact', url }];
  });
}

/** URLs of the work item's Hyperlink relations. */
export function parseHyperlinks(raw: unknown): string[] {
  const relations = (raw as { relations?: unknown } | undefined)?.relations;
  return (Array.isArray(relations) ? relations : []).flatMap((entry) => {
    const r = entry as { rel?: unknown; url?: unknown };
    return r?.rel === 'Hyperlink' && typeof r.url === 'string' ? [r.url] : [];
  });
}

/** States of a work item type from `get_type` (`states: [{ name, color, category }]`). */
export function parseStates(raw: unknown): WorkItemState[] {
  const states = (raw as { states?: unknown } | undefined)?.states;
  return (Array.isArray(states) ? states : []).flatMap((s) => {
    const e = s as Record<string, unknown>;
    return typeof e?.name === 'string'
      ? [{ name: e.name, color: typeof e.color === 'string' ? e.color : undefined, category: typeof e.category === 'string' ? e.category : undefined }]
      : [];
  });
}

export function workItemUrl(orgUrl: string, project: string, id: number): string {
  return `${orgUrl.replace(/\/$/, '')}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
}

export function buildBacklogWiql(areaPath: string, types: string[]): string {
  const esc = (s: string): string => s.replace(/'/g, "''");
  // Both filters are optional: boards saved without an area path or a type filter list the whole project.
  const conditions = [
    ...(areaPath ? [`[System.AreaPath] UNDER '${esc(areaPath)}'`] : []),
    ...(types.length ? [`[System.WorkItemType] IN (${types.map((t) => `'${esc(t)}'`).join(', ')})`] : []),
    `[System.State] NOT IN ('Done', 'Closed', 'Removed', 'Completed')`,
  ];
  return `SELECT [System.Id] FROM WorkItems WHERE ${conditions.join(' AND ')} ORDER BY [Microsoft.VSTS.Common.BacklogPriority] ASC`;
}
