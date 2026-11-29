import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, run as dbRun } from '../server/db';
import { prState } from '../server/flows/github';
import { flows } from '../server/flows/service';
import { settings } from '../server/settings';
import { initVault } from '../server/vault';

vi.mock('../server/flows/github.js', async (original) => ({ ...(await original<object>()), prState: vi.fn() }));

type StoredFlow = NonNullable<ReturnType<typeof flows.get>>;
const internals = flows as unknown as { save: (f: StoredFlow) => void; recheck: (f: StoredFlow) => Promise<void>; rechecked: Map<string, number> };

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-flow-recheck-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('repos', [{ name: 'r', url: 'https://github.com/o/r.git' }]);
});

beforeEach(() => {
  dbRun('DELETE FROM flows');
  internals.rechecked.clear();
});

/** A flow whose PR review step of task 11 needs you. */
function blockedFlow(state: Record<string, unknown> = {}): StoredFlow {
  const f = flows.pause(
    flows.create({
      area: 'Team',
      story: { id: 10, title: 'Story' },
      tasks: [{ id: 11, title: 't', repo: 'r' }],
      templateId: 'code-only',
      autopilot: true,
      autoMerge: true,
    }).id,
  );
  for (const s of f.steps) {
    s.prUrl = 'https://github.com/o/r/pull/5';
    if (s.kind === 'implement') {
      s.status = 'done';
    }
    if (s.kind === 'pr-review') {
      Object.assign(s, { status: 'attention', error: 'Auto-pilot could not fix the failing checks', state });
    }
  }
  f.status = 'attention';
  internals.save(f);

  return flows.get(f.id)!;
}

const pr = (patch: object) => ({ state: 'OPEN', checks: 'SUCCESS', mergeable: 'MERGEABLE', ...patch }) as never;

describe('a pull request step that needs you', () => {
  it.each([
    ['merged outside the flow', {}, { state: 'MERGED' }, 'running'],
    ['stuck checks green again', { stuck: true }, {}, 'running'],
    ['checks green but blocked for another reason', {}, {}, 'attention'],
    ['stuck checks still failing', { stuck: true }, { checks: 'FAILURE' }, 'attention'],
  ])('%s', async (_, state, patch, expected) => {
    // Given a flow blocked on its PR review step
    const f = blockedFlow(state);
    vi.mocked(prState).mockResolvedValue(pr(patch));

    // When the engine looks at it again
    await internals.recheck(f);

    // Then it continues only when the PR was merged or the stuck checks passed
    const after = flows.get(f.id)!;
    expect(after.status).toBe(expected);
    expect(after.steps.find((s) => s.kind === 'pr-review')!.status).toBe(expected);
  });
});

describe('watching a pull request opened outside Orrery', () => {
  it('creates a review and merge flow without a work item, once per pull request', async () => {
    // Given an open pull request of a configured repository
    vi.mocked(prState).mockResolvedValue(pr({ url: 'https://github.com/o/r/pull/7', title: 'Fix login' }));

    // When it is watched
    const f = flows.pause((await flows.adoptPr({ url: 'https://github.com/O/R/pull/7', autopilot: true, autoMerge: false })).id);

    // Then the flow reviews and merges that pull request in the configured repository, and refuses a second flow for it
    expect(f.steps.map((s) => `${s.kind}:${s.prUrl}:${s.taskId}`)).toEqual([
      'pr-review:https://github.com/o/r/pull/7:undefined',
      'merge:https://github.com/o/r/pull/7:undefined',
    ]);
    expect(f.pr).toEqual({ url: 'https://github.com/o/r/pull/7', title: 'Fix login', repo: { name: 'r', url: 'https://github.com/o/r.git' } });
    expect(f.storyPickedUp).toBe(true);
    expect(flows.workItemUrls(f)).toEqual({});
    await expect(flows.adoptPr({ url: 'https://github.com/o/r/pull/7', autopilot: true, autoMerge: false })).rejects.toThrow('already watches');
  });

  it('rejects closed pull requests and other URLs', async () => {
    vi.mocked(prState).mockResolvedValue(pr({ state: 'MERGED' }));
    await expect(flows.adoptPr({ url: 'https://github.com/o/r/pull/8', autopilot: true, autoMerge: false })).rejects.toThrow('merged');
    await expect(flows.adoptPr({ url: 'https://dev.azure.com/o/p/_git/r/pullrequest/1', autopilot: true, autoMerge: false })).rejects.toThrow(
      'GitHub pull request URL',
    );
  });
});
