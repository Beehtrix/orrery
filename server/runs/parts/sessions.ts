import { all } from '../../db.js';
import { bus } from '../../events.js';
import { errorMessage } from '../../util.js';
import { ACTIVE, type RunMeta } from '../run.js';
import { type SessionNode, type TreeFlow, type TreeRun, buildTree, needsDescription, nestsUnderParent, workItemMeta } from '../tree.js';
import { RunManager } from "../manager.js";
import { DESCRIBE_EVERY_MS, Row, TREE_LIMIT } from "../manager.js";

/** Runs grouped for the sessions panel; fills in the work items of older runs in the background. */
export function tree(self: RunManager, includeArchived = false): SessionNode[] {
    // Chats from before lastUserAt was recorded: their last user message is read from the transcript.
    const rows = all<Pick<Row, 'id' | 'kind' | 'title' | 'status' | 'meta' | 'created_at' | 'updated_at'> & { last_user_at: number | null }>(
      `SELECT id, kind, title, status, meta, created_at, updated_at,
         CASE WHEN kind = 'chat' AND json_extract(meta, '$.lastUserAt') IS NULL
           THEN (SELECT max(json_extract(value, '$.ts')) FROM json_each(transcript) WHERE json_extract(value, '$.role') = 'user') END AS last_user_at
       FROM runs${includeArchived ? '' : " WHERE coalesce(json_extract(meta, '$.archived'), 0) = 0"} ORDER BY updated_at DESC LIMIT ?`,
      TREE_LIMIT,
    );
    const list: TreeRun[] = rows.map((r) => {
      const live = self.runs.get(r.id);
      const run = live
        ? { id: live.id, kind: live.kind, title: live.title, status: live.status, updatedAt: live.updatedAt, meta: live.meta }
        : { id: r.id, kind: r.kind, title: r.title, status: r.status, updatedAt: r.updated_at, meta: JSON.parse(r.meta) as RunMeta };
      return { ...run, touchedAt: run.meta.lastUserAt ?? r.last_user_at ?? r.created_at };
    });
    const flows = all<{ id: string; status: string; story: string | null; tasks: string | null }>(
      "SELECT id, status, json_extract(data, '$.story') AS story, json_extract(data, '$.tasks') AS tasks FROM flows ORDER BY created_at DESC",
    ).flatMap((f): TreeFlow[] => (f.story ? [{ id: f.id, status: f.status, story: JSON.parse(f.story), tasks: f.tasks ? JSON.parse(f.tasks) : [] }] : []));
    const automations: Record<string, string> = { dependabot: 'Dependabot' };
    for (const a of all<{ id: string; name: string | null }>("SELECT id, json_extract(config, '$.name') AS name FROM automations")) {
      automations[a.id] = a.name ?? a.id;
    }
    void self.describeWorkItems(list.filter((r) => needsDescription(r.meta) && !self.undescribable.has(r.meta.workItemId!)));
    return buildTree(list, { flows, automations });
  }

/** Archived runs leave the sessions tree until archived runs are shown; active runs are skipped. Returns how many changed. */
export function archive(self: RunManager, ids: string[], archived: boolean): number {
    let changed = 0;
    for (const id of ids) {
      const run = self.get(id);
      if (!run || ACTIVE.includes(run.status) || !!run.meta.archived === archived) {
        continue;
      }
      run.meta.archived = archived || undefined;
      self.save(run);
      bus.publish('run', { snapshot: run.snapshot(), messages: [] });
      changed++;
    }
    return changed;
  }

/** Older runs only know their work item id: reads title, type and story from Azure DevOps so the tree can group them. */
export async function describeWorkItems(self: RunManager, list: TreeRun[]): Promise<void> {
    if (!list.length || Date.now() < self.describeAfter) {
      return;
    }
    self.describeAfter = Date.now() + DESCRIBE_EVERY_MS;
    const byArea = new Map<string, TreeRun[]>();
    for (const r of list) {
      const key = r.meta.areaName ?? '';
      byArea.set(key, [...(byArea.get(key) ?? []), r]);
    }
    let changed = 0;
    for (const [areaName, group] of byArea) {
      try {
        const area = self.areaNamed(areaName || undefined);
        const found = new Map((await self.workItemBatch(area, [...new Set(group.map((r) => r.meta.workItemId!))])).map((w) => [w.id, w]));
        const parentIds = [...found.values()].filter((w) => w.parentId && nestsUnderParent(w.type) && !found.has(w.parentId)).map((w) => w.parentId!);
        if (parentIds.length) {
          (await self.workItemBatch(area, [...new Set(parentIds)])).forEach((p) => found.set(p.id, p));
        }
        for (const r of group) {
          const wi = found.get(r.meta.workItemId!);
          const patch = wi && workItemMeta(wi, wi.parentId ? found.get(wi.parentId) : undefined);
          if (!patch || needsDescription(patch)) {
            self.undescribable.add(r.meta.workItemId!);
          }
          if (patch) {
            self.patchMeta(r.id, patch);
            changed++;
          }
        }
      } catch (e) {
        console.warn(`Could not read the work items of older runs: ${errorMessage(e)}`);
      }
    }
    if (changed) {
      bus.publish('run', { described: changed });
    }
  }
