import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDER_MARKER,
  TASKED_MARKER,
  isProcessTask,
  markerComment,
  placeholderTask,
  processEstimatesToFill,
  selectForEstimate,
  taskingMarker,
} from '../server/trackers/estimate';
import type { WorkItem } from '../server/trackers/types';

const wi = (id: number, type: string, title: string, state = 'Active', parentId?: number, context = false): WorkItem => ({
  id,
  type,
  title,
  state,
  parentId,
  context,
  url: '',
  source: 'sprint',
});

describe('isProcessTask', () => {
  it('matches the tasks the template creates', () => {
    for (const t of [
      'Tasking',
      'Non-Functional Requirements',
      'Technical test',
      'FA/Technical test',
      'FA Test',
      'Deploy to stg',
      'Deploy VendorExperience MFE to Production',
      'Done',
    ]) {
      expect(isProcessTask(t)).toBe(true);
    }
    for (const t of ['create an endpoint', 'Implementation', 'Fix deploy script']) {
      expect(isProcessTask(t)).toBe(false);
    }
  });
});

describe('processEstimatesToFill', () => {
  const task = (id: number, title: string, extra: Partial<WorkItem> = {}): WorkItem => ({ ...wi(id, 'Task', title, 'New', 1), ...extra });

  it('copies remaining hours into the missing original estimate of open process tasks only', () => {
    const items = [
      task(1, 'Deploy to stg', { remainingWork: 0.5 }),
      task(2, 'Done', { remainingWork: 0.25, originalEstimate: 1 }),
      task(3, 'Tasking', { remainingWork: 0 }),
      task(4, 'create an endpoint', { remainingWork: 20 }),
      task(5, 'FA Test', { remainingWork: 1, state: 'Closed' }),
    ];
    expect(processEstimatesToFill(items)).toEqual([{ id: 1, hours: 0.5 }]);
  });
});

describe('selectForEstimate', () => {
  const types = ['User Story', 'Bug'];
  const process = (parent: number, base: number): WorkItem[] =>
    ['Tasking', 'Technical test', 'Deploy to stg', 'Done'].map((t, i) => wi(base + i, 'Task', t, 'New', parent));
  const described = 'As a reseller I want to see the Azure plans of a tenant so that I can bill them correctly every month.';
  const story = (id: number, title: string, description?: string, state = 'Active'): WorkItem => ({ ...wi(id, 'User Story', title, state), description });
  const modes = (r: ReturnType<typeof selectForEstimate>): [number, string][] => r.pick.map((p) => [p.item.id, p.mode]);

  it('tasks described stories, gives thin stories a placeholder and other types an Implementation task', () => {
    const items = [story(1, 'A', `<div>${described}</div>`), ...process(1, 10), story(2, 'Thin', '<div>&nbsp;</div>'), wi(3, 'Bug', 'B')];
    expect(modes(selectForEstimate(items, types))).toEqual([
      [1, 'tasking'],
      [2, 'placeholder'],
      [3, 'implementation'],
    ]);
  });

  it('uses the marker comments: tasked stories are skipped, placeholder stories are tasked once they have a description', () => {
    const items = [
      story(1, 'Tasked', described),
      story(2, 'Placeholder, now described', described),
      wi(20, 'Task', 'Implementation', 'New', 2),
      story(3, 'Placeholder, still thin'),
    ];
    const markers = new Map<number, 'tasked' | 'placeholder'>([
      [1, 'tasked'],
      [2, 'placeholder'],
      [3, 'placeholder'],
    ]);
    const r = selectForEstimate(items, types, markers);
    expect(modes(r)).toEqual([[2, 'tasking']]);
    expect(r.skipped).toEqual([
      { id: 1, reason: 'already tasked by Orrery' },
      { id: 3, reason: 'placeholder created, waiting for a description' },
    ]);
  });

  it('skips items that already have dev tasks without a marker, done items, tasks, context parents and other types', () => {
    const items = [
      story(1, 'Has work', described),
      wi(20, 'Task', 'create an endpoint', 'New', 1),
      wi(2, 'Bug', 'Has work'),
      wi(21, 'Task', 'Fix it', 'New', 2),
      story(3, 'Finished', described, 'Closed'),
      wi(4, 'Feature', 'Not a story'),
      wi(5, 'User Story', 'Parent only', 'Active', undefined, true),
      story(6, 'Removed task only', described),
      wi(22, 'Task', 'Old work', 'Removed', 6),
    ];
    const r = selectForEstimate(items, types);
    expect(modes(r)).toEqual([[6, 'tasking']]);
    expect(r.skipped).toEqual([
      { id: 1, reason: 'already has tasks not created by Orrery' },
      { id: 2, reason: 'already has an implementation task' },
      { id: 3, reason: 'already done' },
    ]);
  });
});

describe('taskingMarker', () => {
  it('finds the marker tokens, TASKED winning over PLACEHOLDER', () => {
    expect(taskingMarker(['nice story', '<p>Placeholder...</p><p><code>[ORRERY:PLACEHOLDER]</code></p>'])).toBe('placeholder');
    expect(taskingMarker([`<code>[${PLACEHOLDER_MARKER}]</code>`, `<code>[${TASKED_MARKER}]</code>`])).toBe('tasked');
    expect(taskingMarker(['STORY_SPLIT by hand'])).toBeUndefined();
  });

  it('is found again in the comment the app posts', () => {
    const task: WorkItem = { ...wi(7, 'Task', '[VE Server] Add <endpoint>', 'New', 1), originalEstimate: 3 };
    expect(taskingMarker([markerComment('tasked', [task], '2026-11-19')])).toBe('tasked');
    expect(taskingMarker([markerComment('placeholder', [task], '2026-11-19')])).toBe('placeholder');
    expect(markerComment('tasked', [task], '2026-11-19')).toContain('Add &lt;endpoint&gt; (3 h)');
  });
});

describe('placeholderTask', () => {
  it('is the New Implementation task, not a started or removed one', () => {
    expect(placeholderTask([wi(1, 'Task', 'Tasking', 'New', 9), wi(2, 'Task', 'Implementation', 'New', 9)])?.id).toBe(2);
    expect(placeholderTask([wi(2, 'Task', 'Implementation', 'Active', 9)])).toBeUndefined();
    expect(placeholderTask([wi(2, 'Task', 'Implementation', 'Removed', 9)])).toBeUndefined();
  });
});
