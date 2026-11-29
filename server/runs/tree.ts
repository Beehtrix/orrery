import type { WorkItem } from '../trackers/types.js';
import { ACTIVE, type RunKind, type RunMeta, type RunStatus } from './run.js';

export type TreeRunMeta = Pick<
  RunMeta,
  | 'workItemId'
  | 'workItemUrl'
  | 'workItemTitle'
  | 'workItemType'
  | 'workItemParent'
  | 'areaName'
  | 'automationId'
  | 'monitoringReportId'
  | 'archived'
  | 'forkOf'
>;

export interface TreeRun {
  id: string;
  kind: RunKind;
  title: string;
  status: RunStatus;
  updatedAt: number;
  /** When the user last wrote to it, else when it started. */
  touchedAt?: number;
  meta: TreeRunMeta;
}

export interface TreeFlow {
  id: string;
  status: string;
  story: { id: number; title: string; url?: string };
  tasks: { id: number; title: string }[];
}

export interface SessionLeaf {
  id: string;
  kind: RunKind;
  /** Short name under its parent ("Technical test", "Implement"...); `title` is the full one. */
  label: string;
  /** Task the run worked on, when it sits under the task's story. */
  detail?: string;
  title: string;
  status: RunStatus;
  updatedAt: number;
  archived?: boolean;
  /** Chats forked from this one. */
  forks?: SessionLeaf[];
}

export interface SessionNode {
  key: string;
  label: string;
  type: 'group' | 'folder' | 'workItem' | 'automation';
  workItem?: { id: number; type?: string; url?: string };
  flow?: { id: string; status: string };
  children: SessionNode[];
  runs: SessionLeaf[];
  updatedAt: number;
  /** Runs below waiting for the user. */
  waiting: number;
  /** Runs below working right now. */
  active: number;
  archived: boolean;
}

const KIND_LABELS: Record<RunKind, string> = {
  chat: 'Chat',
  implement: 'Implement',
  subtask: 'Subtasking',
  test: 'Test',
  automation: 'Automation',
  monitoring: 'Monitoring',
  fix: 'Fix',
  autopilot: 'Auto-pilot',
  publish: 'Pull request',
  compare: 'Model comparison',
};

/** Tasks have no node of their own: their runs sit under the story. Stories, bugs and spikes are top-level. */
export const nestsUnderParent = (type?: string): boolean => type?.toLowerCase() === 'task';

export const OLD_DAYS = 5;

export function workItemMeta(
  wi: WorkItem,
  parent?: WorkItem,
): Pick<RunMeta, 'workItemId' | 'workItemUrl' | 'workItemTitle' | 'workItemType' | 'workItemParent'> {
  const p = parent && parent.id === wi.parentId ? parent : undefined;
  return {
    workItemId: wi.id,
    workItemUrl: wi.url,
    workItemTitle: wi.title,
    workItemType: wi.type,
    workItemParent: wi.parentId && nestsUnderParent(wi.type) ? { id: wi.parentId, title: p?.title, type: p?.type, url: p?.url } : undefined,
  };
}

/** The tree cannot place the run yet: its work item type, or the title of a task's story, is unknown. */
export const needsDescription = (m: TreeRunMeta): boolean => !!m.workItemId && (!m.workItemType || (!!m.workItemParent && !m.workItemParent.title));

function node(key: string, label: string, type: SessionNode['type'], extra: Partial<SessionNode> = {}): SessionNode {
  return { key, label, type, children: [], runs: [], updatedAt: 0, waiting: 0, active: 0, archived: false, ...extra };
}

function leaf(run: TreeRun, label: string, detail?: string): SessionLeaf {
  return {
    id: run.id,
    kind: run.kind,
    label,
    detail,
    title: run.title,
    status: run.status,
    updatedAt: run.updatedAt,
    archived: run.meta.archived || undefined,
  };
}

/** "Technical test AB#12 Title" -> "Technical test"; implement runs ("AB#12 Title") fall back to the kind. */
function workItemRunLabel(run: TreeRun): string {
  return (
    run.title
      .split(/\s*(?:AB)?#\d+/)[0]
      .replace(/:$/, '')
      .trim() || KIND_LABELS[run.kind]
  );
}

/** A session and its forks, all the way down. */
const family = (l: SessionLeaf): SessionLeaf[] => [l, ...(l.forks ?? []).flatMap(family)];
const latest = (l: SessionLeaf): number => Math.max(...family(l).map((f) => f.updatedAt));

function sortLeaves(list: SessionLeaf[]): void {
  list.sort((a, b) => latest(b) - latest(a));
  list.forEach((l) => l.forks && sortLeaves(l.forks));
}

function rollUp(n: SessionNode): void {
  n.children.forEach(rollUp);
  sortLeaves(n.runs);
  // Groups keep their fixed order; work items and automations go newest first.
  if (!n.children.some((c) => c.type === 'group')) {
    n.children.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  const busy = (s: RunStatus): boolean => ACTIVE.includes(s) && s !== 'needsInput';
  const runs = n.runs.flatMap(family);
  n.updatedAt = Math.max(0, ...runs.map((r) => r.updatedAt), ...n.children.map((c) => c.updatedAt));
  n.waiting = runs.filter((r) => r.status === 'needsInput').length + n.children.reduce((s, c) => s + c.waiting, 0);
  n.active = runs.filter((r) => busy(r.status)).length + n.children.reduce((s, c) => s + c.active, 0);
  const all = [...runs.map((r) => !!r.archived), ...n.children.map((c) => c.archived)];
  n.archived = all.length > 0 && all.every(Boolean);
}

/**
 * Groups runs for the sessions panel: work items (story > runs, its tasks' runs included; a story with a flow carries it),
 * tasking and estimates, general chats, monitoring, automations, and anything else; sessions untouched for
 * OLD_DAYS go to an "Older" root with the same groups. `flows` newest first.
 */
export function buildTree(runs: TreeRun[], ctx: { flows: TreeFlow[]; automations: Record<string, string>; now?: number }): SessionNode[] {
  const info = new Map<number, { title?: string; type?: string; url?: string; parent?: number }>();
  const learn = (id: number, add: { title?: string; type?: string; url?: string; parent?: number }): void => {
    const known = info.get(id) ?? {};
    info.set(id, { title: known.title ?? add.title, type: known.type ?? add.type, url: known.url ?? add.url, parent: known.parent ?? add.parent });
  };
  for (const { meta: m } of runs) {
    if (m.workItemId) {
      learn(m.workItemId, { title: m.workItemTitle, type: m.workItemType, url: m.workItemUrl, parent: m.workItemParent?.id });
    }
    if (m.workItemParent) {
      learn(m.workItemParent.id, { title: m.workItemParent.title, type: m.workItemParent.type, url: m.workItemParent.url });
    }
  }
  const flowOf = new Map<number, TreeFlow>();
  for (const f of ctx.flows) {
    if (!flowOf.has(f.story.id)) {
      flowOf.set(f.story.id, f);
    }
    learn(f.story.id, { title: f.story.title, url: f.story.url });
    f.tasks.filter((t) => t.id !== f.story.id).forEach((t) => learn(t.id, { title: t.title, parent: f.story.id }));
  }
  const storyOf = (id: number): number | undefined => {
    const i = info.get(id);
    return i?.parent && (!i.type || nestsUnderParent(i.type)) ? i.parent : undefined;
  };
  const homeOf = (run: TreeRun): number | undefined =>
    run.meta.workItemId && run.kind !== 'subtask' ? (storyOf(run.meta.workItemId) ?? run.meta.workItemId) : undefined;

  // A fork sits under the session it came from while that one is listed.
  const byId = new Map(runs.map((r) => [r.id, r]));
  const parentOf = (r: TreeRun): TreeRun | undefined => (r.meta.forkOf ? byId.get(r.meta.forkOf) : undefined);
  const rootOf = (r: TreeRun): TreeRun => {
    const seen = new Set<string>();
    let root = r;
    for (let p = parentOf(root); p && !seen.has(p.id); p = parentOf(root)) {
      seen.add(root.id);
      root = p;
    }
    return root;
  };

  // A story goes to Older as a whole, a session with its forks, other sessions one by one; running or waiting ones never do.
  const oldBefore = (ctx.now ?? Date.now()) - OLD_DAYS * 86_400_000;
  const touched = (r: TreeRun): number => (ACTIVE.includes(r.status) ? Infinity : (r.touchedAt ?? r.updatedAt));
  const storyTouched = new Map<number, number>();
  const familyTouched = new Map<string, number>();
  for (const r of runs) {
    const root = rootOf(r);
    const home = homeOf(root);
    if (home) {
      storyTouched.set(home, Math.max(storyTouched.get(home) ?? 0, touched(r)));
    }
    familyTouched.set(root.id, Math.max(familyTouched.get(root.id) ?? 0, touched(r)));
  }
  const isOld = (r: TreeRun): boolean => {
    const root = rootOf(r);
    const home = homeOf(root);
    return (home ? storyTouched.get(home)! : familyTouched.get(root.id)!) < oldBefore;
  };

  const groups = (list: TreeRun[], prefix: string): SessionNode[] => {
    const workItems = node(`${prefix}workitems`, 'Work items', 'group');
    const tasking = node(`${prefix}tasking`, 'Tasking', 'group');
    const chats = node(`${prefix}chats`, 'Chats', 'group');
    const monitoring = node(`${prefix}monitoring`, 'Monitoring', 'group');
    const automations = node(`${prefix}automations`, 'Automations', 'group');
    const other = node(`${prefix}other`, 'Other', 'group');
    const placed = new Map<number, SessionNode>();
    const place = (id: number): SessionNode => {
      const existing = placed.get(id);
      if (existing) {
        return existing;
      }
      const i = info.get(id) ?? {};
      const flow = flowOf.get(id);
      const n = node(`wi:${id}`, i.title ?? `#${id}`, 'workItem', {
        workItem: { id, type: i.type, url: i.url },
        flow: flow && { id: flow.id, status: flow.status },
      });
      placed.set(id, n);
      workItems.children.push(n);
      return n;
    };
    const byAutomation = new Map<string, SessionNode>();
    const forks: TreeRun[] = [];
    for (const run of list) {
      const m = run.meta;
      const home = homeOf(run);
      if (parentOf(run)) {
        forks.push(run);
      } else if (run.kind === 'subtask') {
        // Mostly started for the whole sprint at once: one list, not one entry under every story.
        tasking.runs.push(leaf(run, (m.workItemId && info.get(m.workItemId)?.title) || run.title));
      } else if (home) {
        const task = home !== m.workItemId ? (info.get(m.workItemId!)?.title ?? `#${m.workItemId}`) : undefined;
        place(home).runs.push(leaf(run, workItemRunLabel(run), task));
      } else if (run.kind === 'chat') {
        chats.runs.push(leaf(run, run.title));
      } else if (run.kind === 'automation') {
        const id = m.automationId ?? run.title;
        const name = ctx.automations[id] ?? run.title.replace(/ - \d{4}-\d\d-\d\d.*$/, '');
        let n = byAutomation.get(id);
        if (!n) {
          n = node(`${prefix}auto:${id}`, name, 'automation');
          byAutomation.set(id, n);
          automations.children.push(n);
        }
        n.runs.push(leaf(run, run.title.startsWith(`${name} - `) ? run.title.slice(name.length + 3) : run.title));
      } else if (run.kind === 'monitoring' || m.monitoringReportId) {
        monitoring.runs.push(leaf(run, run.title));
      } else {
        other.runs.push(leaf(run, run.title));
      }
    }
    const result = [workItems, tasking, chats, monitoring, automations, other];
    const leafOf = new Map<string, SessionLeaf>();
    const collect = (n: SessionNode): void => {
      n.runs.forEach((l) => leafOf.set(l.id, l));
      n.children.forEach(collect);
    };
    result.forEach(collect);
    const forkLeaves = forks.map((run) => {
      const l = leaf(run, run.title);
      leafOf.set(run.id, l);
      return { run, l };
    });
    for (const { run, l } of forkLeaves) {
      const parent = leafOf.get(parentOf(run)!.id);
      if (parent) {
        (parent.forks ??= []).push(l);
      } else {
        (run.kind === 'chat' ? chats : other).runs.push(l);
      }
    }
    return result;
  };

  const filled = (g: SessionNode): boolean => g.runs.length > 0 || g.children.length > 0;
  // Chats stays even when empty: it is where new chats appear.
  const roots = groups(
    runs.filter((r) => !isOld(r)),
    '',
  ).filter((g) => g.key === 'chats' || filled(g));
  const older = groups(runs.filter(isOld), 'older:').filter(filled);
  if (older.length) {
    roots.push(node('older', `Older than ${OLD_DAYS} days`, 'folder', { children: older }));
  }
  roots.forEach(rollUp);
  return roots;
}
