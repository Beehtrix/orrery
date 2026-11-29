import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, run as dbRun } from '../server/db';
import { flows } from '../server/flows/service';
import { DEFAULT_TEMPLATES, expandTemplate, templateOf } from '../server/flows/types';
import { runs } from '../server/runs/manager';
import { settings } from '../server/settings';
import { initVault } from '../server/vault';

const keys = (steps: { kind: string; taskId?: number }[]): string[] => steps.map((s) => `${s.kind}:${s.taskId}`);

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-flow-edit-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('repos', [
    { name: 'r', url: 'https://github.com/o/r.git' },
    { name: 'other', url: 'https://github.com/o/other.git' },
  ]);
});

// A story has one flow: every test starts without any.
beforeEach(() => dbRun('DELETE FROM flows'));

type StoredFlow = NonNullable<ReturnType<typeof flows.get>>;
// Puts a flow in a given state; the service only exposes user actions.
const saveFlow = (f: StoredFlow): void => (flows as unknown as { save: (x: StoredFlow) => void }).save(f);

/** A paused flow, so the engine never starts agents for it. */
function newFlow(prMode: 'per-task' | 'single', taskIds: number[]) {
  const f = flows.create({
    area: 'Team',
    story: { id: 10, title: 'Story' },
    tasks: taskIds.map((id) => ({ id, title: `t${id}`, repo: 'r' })),
    templateId: 'standard',
    autopilot: false,
    autoMerge: false,
    prMode,
  });
  return flows.pause(f.id);
}

describe('one flow per story', () => {
  it('refuses a second flow for a story and lists the flow of each story with its progress', () => {
    // Given a story with a flow
    const f = newFlow('per-task', [11, 12]);

    // When another flow is started for the same story
    // Then it is refused, and the story's flow is listed
    expect(() => newFlow('single', [11])).toThrow('#10 already has a flow (paused)');
    expect(flows.storyFlows()).toEqual([{ storyId: 10, id: f.id, status: 'paused', done: 0, total: f.steps.length }]);
  });
});

describe('starting a flow', () => {
  const input = {
    area: 'Team',
    story: { id: 10, title: 'Story' },
    tasks: [{ id: 11, title: 't', repo: 'r' }],
    templateId: 'standard',
    autopilot: false,
    autoMerge: false,
  };
  const states = [
    { name: 'New', category: 'Proposed' },
    { name: 'Approved', category: 'Proposed' },
    { name: 'Active', category: 'InProgress' },
  ];
  const stub = (state: string) => {
    settings.set('tracker.areas', [
      { name: 'Team', organization: 'o', project: 'p', team: 't', areaPath: 'p', workItemTypes: [], stateAfterPullRequest: 'Resolved' },
    ]);
    const update = vi.spyOn(runs, 'updateWorkItem').mockResolvedValue({} as never);
    vi.spyOn(runs, 'workItem').mockResolvedValue({ id: 10, state, type: 'User Story' } as never);
    vi.spyOn(runs, 'workItemStates').mockResolvedValue(states as never);
    vi.spyOn(runs, 'teamMembers').mockResolvedValue({ members: [], me: { name: 'Me', email: 'me@x.com' } } as never);
    // The engine ticks on its own: never let it start an agent.
    vi.spyOn(runs, 'startImplement').mockRejectedValue(new Error('no agents in tests'));
    return update;
  };
  afterEach(() => vi.restoreAllMocks());

  it.each(['Approved', 'New'])('sets a story in state %s Active and assigned to you', async (state) => {
    // Given a story that work did not start on
    const update = stub(state);

    // When the flow starts
    const f = await flows.start(input);
    flows.pause(f.id);

    // Then the story is Active and assigned to the person who started it
    expect(update).toHaveBeenCalledWith(expect.anything(), 10, { state: 'Active', assignee: 'me@x.com' });
    expect(flows.get(f.id)).toBeDefined();
  });

  it.each(['Active', 'Closed'])('refuses a story in state %s and creates no flow', async (state) => {
    // Given a story that is neither Approved nor New
    const update = stub(state);

    // When a flow is started
    // Then it is refused, and the story is left alone
    await expect(flows.start(input)).rejects.toThrow(`is ${state}`);
    expect(flows.storyFlows()).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('single pull request mode', () => {
  it('codes every task first, then opens, reviews and merges one pull request for the story', () => {
    // Given the standard template and two tasks
    const tasks = [
      { id: 11, title: 'a', repo: 'r' },
      { id: 12, title: 'b', repo: 'r' },
    ];

    // When it is expanded for one pull request
    const steps = expandTemplate(DEFAULT_TEMPLATES[0].steps, tasks, 10, 'single');

    // Then the PR steps run once, after the open-pr step
    expect(keys(steps)).toEqual([
      'implement:11',
      'implement:12',
      'open-pr:10',
      'pr-review:10',
      'test-local:10',
      'merge:10',
      'wait-dev:10',
      'technical-test:10',
      'deploy-stg:10',
    ]);
  });

  it('needs all tasks in one repository', () => {
    expect(() =>
      flows.create({
        area: 'Team',
        story: { id: 10, title: 'Story' },
        tasks: [
          { id: 1, title: 'a', repo: 'r' },
          { id: 2, title: 'b', repo: 'other' },
        ],
        templateId: 'standard',
        autopilot: false,
        autoMerge: false,
        prMode: 'single',
      }),
    ).toThrow('same repository');
  });
});

describe('editing a flow', () => {
  it('adds, removes and reorders tasks, keeping the steps that already ran', async () => {
    // Given a flow whose first task is coded and in review
    const f = newFlow('per-task', [11, 12]);
    const stored = flows.get(f.id)!;
    stored.steps[0].status = 'done';
    stored.steps[1].status = 'waiting';
    saveFlow(stored);
    const doneId = stored.steps[0].id;

    // When task 12 is removed and task 13 is added before task 11
    const edited = await flows.edit(f.id, {
      tasks: [
        { id: 13, title: 't13', repo: 'r' },
        { id: 11, title: 't11', repo: 'r' },
      ],
    });

    // Then task 13 comes first, task 11 keeps its steps and task 12 is gone
    expect(keys(edited.steps)).toEqual([
      'implement:13',
      'pr-review:13',
      'test-local:13',
      'merge:13',
      'implement:11',
      'pr-review:11',
      'test-local:11',
      'merge:11',
      'wait-dev:10',
      'technical-test:10',
      'deploy-stg:10',
    ]);
    expect(edited.steps.find((s) => s.id === doneId)?.status).toBe('done');
    expect(edited.tasks.map((t) => t.id)).toEqual([13, 11]);
    expect(edited.events.at(-1)?.text).toBe('Edited: added #13; removed #12.');
  });

  it('switches a running flow to one pull request: coded tasks stay, per-task PR steps that did not start go', async () => {
    // Given task 11 merged with its own pull request and task 12 not started
    const f = newFlow('per-task', [11, 12]);
    const stored = flows.get(f.id)!;
    for (const s of stored.steps.filter((x) => x.taskId === 11)) {
      s.status = 'done';
    }
    saveFlow(stored);

    // When the flow switches to one pull request
    const edited = await flows.edit(f.id, { tasks: f.tasks, prMode: 'single' });

    // Then task 11's finished steps stay, and task 12 is coded on the story branch with one PR at the end
    expect(edited.prMode).toBe('single');
    expect(keys(edited.steps)).toEqual([
      'pr-review:11',
      'test-local:11',
      'merge:11',
      'implement:11',
      'implement:12',
      'open-pr:10',
      'pr-review:10',
      'test-local:10',
      'merge:10',
      'wait-dev:10',
      'technical-test:10',
      'deploy-stg:10',
    ]);
    expect(edited.steps.filter((s) => s.taskId === 11).every((s) => s.status === 'done')).toBe(true);
  });

  it('refuses to remove a task whose agent is running', async () => {
    const f = newFlow('per-task', [11, 12]);
    const stored = flows.get(f.id)!;
    stored.steps[0].status = 'running';
    saveFlow(stored);

    await expect(flows.edit(f.id, { tasks: [{ id: 12, title: 't12', repo: 'r' }] })).rejects.toThrow('"Implement #11" is running');
  });

  it('keeps one pull request once tasks were coded on the story branch', async () => {
    const f = newFlow('single', [11, 12]);
    const stored = flows.get(f.id)!;
    stored.steps[0].status = 'done';
    stored.steps[0].state = { shared: true };
    saveFlow(stored);

    await expect(flows.edit(f.id, { tasks: f.tasks, prMode: 'per-task' })).rejects.toThrow('keep one pull request');
  });

  it('rebuilds the template of flows created before it was stored', () => {
    const steps = expandTemplate(DEFAULT_TEMPLATES[1].steps, [{ id: 11, title: 'a', repo: 'r' }], 10);

    expect(templateOf({ steps, story: { id: 10, title: '' } })).toEqual(DEFAULT_TEMPLATES[1].steps);
  });
});
