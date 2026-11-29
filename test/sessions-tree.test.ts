import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../server/trackers/types';
import { OLD_DAYS, type SessionNode, type TreeFlow, type TreeRun, buildTree, needsDescription, workItemMeta } from '../server/runs/tree';

const run = (id: string, over: Partial<TreeRun> & { meta?: TreeRun['meta'] } = {}): TreeRun => ({
  id,
  kind: 'chat',
  title: id,
  status: 'idle',
  updatedAt: 1,
  meta: {},
  ...over,
});
// now: 0 keeps every session recent, so these tests ignore the Older root.
const ctx = (over: { flows?: TreeFlow[]; automations?: Record<string, string>; now?: number } = {}) => ({ flows: [], automations: {}, now: 0, ...over });
const find = (nodes: SessionNode[], key: string): SessionNode | undefined => {
  for (const n of nodes) {
    if (n.key === key) {
      return n;
    }
    const hit = find(n.children, key);
    if (hit) {
      return hit;
    }
  }
  return undefined;
};
const wi = (id: number, type: string, parentId?: number): WorkItem => ({
  id,
  type,
  title: `${type} ${id}`,
  state: 'Active',
  url: `https://ado/${id}`,
  source: 'backlog',
  parentId,
});

describe('sessions tree', () => {
  it('puts task runs straight under their story, named after the task', () => {
    const tree = buildTree(
      [
        run('impl', {
          kind: 'implement',
          title: 'AB#2 Do it',
          status: 'coding',
          updatedAt: 5,
          meta: { workItemId: 2, workItemType: 'Task', workItemTitle: 'Do it', workItemParent: { id: 1, title: 'Story one', type: 'User Story' } },
        }),
        run('test', { kind: 'test', title: 'Technical test AB#2 Do it', status: 'needsInput', updatedAt: 4, meta: { workItemId: 2, workItemType: 'Task' } }),
        run('sub', {
          kind: 'subtask',
          title: 'Subtasking AB#1 Story one',
          status: 'done',
          updatedAt: 3,
          meta: { workItemId: 1, workItemType: 'User Story', workItemTitle: 'Story one' },
        }),
      ],
      ctx(),
    );
    const story = find(tree, 'wi:1')!;
    expect(story.label).toBe('Story one');
    expect(story.children).toEqual([]);
    expect(story.runs.map((r) => [r.label, r.detail])).toEqual([
      ['Implement', 'Do it'],
      ['Technical test', 'Do it'],
    ]);
    expect(story).toMatchObject({ waiting: 1, active: 1, updatedAt: 5 });
    expect(find(tree, 'workitems')!.children.map((c) => c.key)).toEqual(['wi:1']);
    expect(find(tree, 'tasking')!.runs.map((r) => r.label)).toEqual(['Story one']);
  });

  it('uses flows to place task runs and marks the story', () => {
    const tree = buildTree(
      [run('ap', { kind: 'autopilot', title: 'Auto-pilot: org/repo/pull/7', meta: { workItemId: 11 } })],
      ctx({ flows: [{ id: 'f1', status: 'running', story: { id: 10, title: 'Flowing story' }, tasks: [{ id: 11, title: 'Task eleven' }] }] }),
    );
    const story = find(tree, 'wi:10')!;
    expect(story).toMatchObject({ label: 'Flowing story', flow: { id: 'f1', status: 'running' } });
    expect(story.runs[0]).toMatchObject({ id: 'ap', detail: 'Task eleven' });
    expect(find(tree, 'wi:11')).toBeUndefined();
  });

  it('groups chats, automations, monitoring and the rest; keeps an empty Chats group', () => {
    expect(buildTree([], ctx()).map((n) => n.key)).toEqual(['chats']);
    const tree = buildTree(
      [
        run('c1', { title: 'How do I use X?' }),
        run('a1', { kind: 'automation', title: 'Daily summary - 2026-11-20 08:00', meta: { automationId: 'a' } }),
        run('m1', { kind: 'fix', title: 'Fix: boom', meta: { monitoringReportId: 'r' } }),
        run('o1', { kind: 'autopilot', title: 'Auto-pilot: x' }),
      ],
      ctx({ automations: { a: 'Daily summary' } }),
    );
    expect(tree.map((n) => n.key)).toEqual(['chats', 'monitoring', 'automations', 'other']);
    expect(find(tree, 'auto:a')!.runs[0].label).toBe('2026-11-20 08:00');
  });

  it('moves sessions untouched for OLD_DAYS to an Older root with the same groups', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const fresh = now - (OLD_DAYS - 1) * day;
    const stale = now - (OLD_DAYS + 1) * day;
    const story = (id: number) => ({ workItemId: id, workItemType: 'User Story', workItemTitle: `Story ${id}` });
    const tree = buildTree(
      [
        run('chat-fresh', { touchedAt: fresh }),
        run('chat-stale', { touchedAt: stale, updatedAt: now }),
        run('s1-old', { kind: 'implement', touchedAt: stale, meta: story(1) }),
        run('s1-new', { kind: 'test', touchedAt: fresh, meta: story(1) }),
        run('s2-old', { kind: 'implement', touchedAt: stale, meta: story(2) }),
        run('s3-waiting', { kind: 'implement', status: 'needsInput', touchedAt: stale, meta: story(3) }),
        run('auto-old', { kind: 'automation', title: 'Daily - 2026-11-01 08:00', touchedAt: stale, meta: { automationId: 'a' } }),
      ],
      ctx({ automations: { a: 'Daily' }, now }),
    );
    expect(tree.map((n) => n.key)).toEqual(['workitems', 'chats', 'older']);
    expect(find(tree, 'chats')!.runs.map((r) => r.id)).toEqual(['chat-fresh']);
    // A story with one recent session stays whole; a waiting one never ages.
    expect(
      find(tree, 'workitems')!
        .children.map((c) => c.key)
        .sort(),
    ).toEqual(['wi:1', 'wi:3']);
    expect(
      find(tree, 'wi:1')!
        .runs.map((r) => r.id)
        .sort(),
    ).toEqual(['s1-new', 's1-old']);
    const older = find(tree, 'older')!;
    expect(older.type).toBe('folder');
    expect(older.children.map((c) => c.key)).toEqual(['older:workitems', 'older:chats', 'older:automations']);
    expect(find(older.children, 'wi:2')!.runs.map((r) => r.id)).toEqual(['s2-old']);
    expect(find(older.children, 'older:chats')!.runs.map((r) => r.id)).toEqual(['chat-stale']);
    expect(find(older.children, 'older:auto:a')!.runs.map((r) => r.id)).toEqual(['auto-old']);
    expect(find(buildTree([run('c', { touchedAt: now })], ctx({ now })), 'older')).toBeUndefined();
  });

  it('marks a node archived only when everything below is archived', () => {
    const tree = buildTree(
      [
        run('a', { kind: 'implement', meta: { workItemId: 1, workItemType: 'Bug', archived: true } }),
        run('b', { kind: 'test', meta: { workItemId: 3, workItemType: 'Bug' } }),
      ],
      ctx(),
    );
    expect(find(tree, 'wi:1')!.archived).toBe(true);
    expect(find(tree, 'wi:3')!.archived).toBe(false);
    expect(find(tree, 'workitems')!.archived).toBe(false);
  });

  it('records the story of a task only', () => {
    expect(workItemMeta(wi(2, 'Task', 1), wi(1, 'User Story')).workItemParent).toEqual({
      id: 1,
      title: 'User Story 1',
      type: 'User Story',
      url: 'https://ado/1',
    });
    expect(workItemMeta(wi(1, 'User Story', 9)).workItemParent).toBeUndefined();
    expect(needsDescription(workItemMeta(wi(2, 'Task', 1)))).toBe(true);
    expect(needsDescription({ workItemId: 5 })).toBe(true);
    expect(needsDescription({ workItemId: 5, workItemType: 'Bug' })).toBe(false);
  });

  it('nests forks under the chat they came from, and keeps the family together when it ages', () => {
    const day = 86_400_000;
    const now = 100 * day;
    const stale = now - (OLD_DAYS + 1) * day;
    const tree = buildTree(
      [
        run('root', { touchedAt: stale, updatedAt: 1 }),
        run('fork', { status: 'running', updatedAt: 3, meta: { forkOf: 'root' } }),
        run('fork2', { touchedAt: stale, updatedAt: 2, meta: { forkOf: 'fork' } }),
        run('orphan', { touchedAt: now, meta: { forkOf: 'deleted' } }),
        run('other', { touchedAt: now, updatedAt: 2 }),
      ],
      ctx({ now }),
    );
    const chats = find(tree, 'chats')!;
    // The running fork keeps its stale parent recent and puts it first.
    expect(chats.runs.map((r) => r.id)).toEqual(['root', 'other', 'orphan']);
    expect(chats.runs[0].forks!.map((f) => f.id)).toEqual(['fork']);
    expect(chats.runs[0].forks![0].forks!.map((f) => f.id)).toEqual(['fork2']);
    expect(chats.active).toBe(1);
    expect(find(tree, 'older')).toBeUndefined();
  });
});
