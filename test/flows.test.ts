import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOPILOT_NEEDS_DECISION,
  AUTOPILOT_SIGNATURE,
  commentsToAddress,
  type PrState,
  mergeBlockers,
  mergePr,
  parsePrUrl,
  threadsToFix,
  threadsToResolve,
} from '../server/flows/github.js';
import { pickUpFields } from '../server/flows/service.js';
import { progressFields } from '../server/trackers/assignment.js';
import { DEFAULT_TEMPLATES, expandTemplate } from '../server/flows/types.js';

vi.mock('../server/signin/signin.js', async (original) => ({ ...(await original<object>()), githubToken: () => 'token' }));

/** Fake GitHub: repository settings as non-admins see them (no allow_* flags), and the merge methods it accepts. */
function fakeGithub(accepted: string[], mergeQueue = false): string[] {
  const tried: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/graphql')) {
        tried.push(`enqueue ${(JSON.parse(init!.body!) as { variables: { id: string; oid: string } }).variables.oid}`);
        return new Response(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'e' } } } }), { status: 200 });
      }
      if (!url.endsWith('/merge')) {
        return new Response(JSON.stringify({ name: 'r' }), { status: 200 });
      }
      const method = (JSON.parse(init!.body!) as { merge_method: string }).merge_method;
      tried.push(method);
      if (mergeQueue) {
        return new Response(JSON.stringify({ message: 'Repository rule violations found\n\nChanges must be made through the merge queue\n\n' }), {
          status: 405,
        });
      }
      return accepted.includes(method)
        ? new Response(JSON.stringify({ sha: 'merged-sha', merged: true, message: 'ok' }), { status: 200 })
        : new Response(JSON.stringify({ message: `${method[0].toUpperCase()}${method.slice(1)} merges are not allowed on this repository.` }), { status: 405 });
    }),
  );
  return tried;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const target = { id: 'PR_node', url: 'https://github.com/o/r/pull/1', headSha: 'abc' };

describe('mergePr', () => {
  it('falls back to the next merge method the repository allows', async () => {
    // Given a repository that refuses squash merges
    const tried = fakeGithub(['merge']);

    // When the pull request is merged
    const result = await mergePr(target);

    // Then squash is tried first and a merge commit is used
    expect(tried).toEqual(['squash', 'merge']);
    expect(result).toEqual({ sha: 'merged-sha' });
  });

  it('reports the refusal when no method is allowed', async () => {
    const tried = fakeGithub([]);

    await expect(mergePr(target)).rejects.toThrow('Rebase merges are not allowed');
    expect(tried).toEqual(['squash', 'merge', 'rebase']);
  });

  it('adds the pull request to the merge queue when the repository requires it', async () => {
    // Given a repository whose rules only allow merging through the merge queue
    const tried = fakeGithub([], true);

    // When the pull request is merged
    const result = await mergePr(target);

    // Then it is queued at the head that was checked
    expect(result).toEqual({ queued: true });
    expect(tried).toEqual(['squash', 'enqueue abc']);
  });
});

const pr = (over: Partial<PrState> = {}): PrState => ({
  id: 'PR_1',
  url: 'https://github.com/o/r/pull/1',
  title: 'PR',
  state: 'OPEN',
  draft: false,
  inMergeQueue: false,
  headBranch: 'AB#1',
  headSha: 'abc',
  baseBranch: 'main',
  reviewDecision: 'APPROVED',
  mergeable: 'MERGEABLE',
  checks: 'SUCCESS',
  checkRuns: [],
  threads: [],
  comments: [],
  pendingReviewers: [],
  ...over,
});

const thread = (id: string, resolved: boolean, ...bodies: string[]) => ({
  id,
  resolved,
  outdated: false,
  comments: bodies.map((body, i) => ({ id: i + 1, author: i % 2 ? 'me' : 'reviewer', body, url: 'u' })),
});

describe('flows', () => {
  it('expands each-task blocks per task in order, then the once-steps for the story', () => {
    const steps = expandTemplate(
      DEFAULT_TEMPLATES[0].steps,
      [
        { id: 11, title: 'a', repo: 'r' },
        { id: 12, title: 'b', repo: 'r' },
      ],
      10,
    );
    expect(steps.map((s) => `${s.kind}:${s.taskId}`)).toEqual([
      'implement:11',
      'pr-review:11',
      'test-local:11',
      'merge:11',
      'implement:12',
      'pr-review:12',
      'test-local:12',
      'merge:12',
      'wait-dev:10',
      'technical-test:10',
      'deploy-stg:10',
    ]);
    expect(steps.every((s) => s.status === 'pending')).toBe(true);
  });

  it('repeats a later each-task block separately', () => {
    const steps = expandTemplate(
      [
        { kind: 'implement', scope: 'each-task' },
        { kind: 'approval', scope: 'once' },
        { kind: 'technical-test', scope: 'each-task' },
      ],
      [
        { id: 1, title: '', repo: 'r' },
        { id: 2, title: '', repo: 'r' },
      ],
      9,
    );
    expect(steps.map((s) => `${s.kind}:${s.taskId}`)).toEqual(['implement:1', 'implement:2', 'approval:9', 'technical-test:1', 'technical-test:2']);
  });

  it('parses GitHub pull request urls', () => {
    expect(parsePrUrl('https://github.com/acme/Acme.Orders.Hub/pull/2787')).toEqual({ owner: 'acme', repo: 'Acme.Orders.Hub', number: 2787 });
    expect(parsePrUrl('https://dev.azure.com/org/p/_git/r/pullrequest/5')).toBeUndefined();
  });

  it('fixes unresolved threads until the auto-pilot replied', () => {
    const state = pr({
      threads: [
        thread('t1', false, 'Rename this'),
        thread('t2', false, 'Add a test', `Done in abc.\n\n${AUTOPILOT_SIGNATURE}`),
        thread('t3', false, 'Add a test', `Done.\r\n\r\n--\r\n🤖 Copilot`, 'Still missing the null case'),
        thread('t4', true, 'Typo'),
      ],
    });
    expect(threadsToFix(state).map((t) => t.id)).toEqual(['t1', 't3']);
  });

  it('resolves only the threads the auto-pilot was given and fixed', () => {
    // Given threads in every state, of which the auto-pilot handled t1 to t4
    const state = pr({
      threads: [
        thread('t1', false, 'Rename this', `Done in abc.\r\n\r\n--\r\n🤖 Copilot`),
        thread('t2', false, 'Use a map', `${AUTOPILOT_NEEDS_DECISION} a map would change the order.\n\n${AUTOPILOT_SIGNATURE}`),
        thread('t3', false, 'Add a test', `Done.\n\n${AUTOPILOT_SIGNATURE}`, 'Still missing the null case'),
        thread('t4', true, 'Typo', `Fixed.\n\n${AUTOPILOT_SIGNATURE}`),
        thread('t5', false, 'Question', `Answered.\n\n${AUTOPILOT_SIGNATURE}`),
      ],
    });

    // When / Then: only the fixed thread with the auto-pilot's last word is resolved
    expect(threadsToResolve(state, new Set(['t1', 't2', 't3', 't4'])).map((t) => t.id)).toEqual(['t1']);
  });

  it('picks a task up: Active and assigned to me, without moving finished tasks back', () => {
    const states = [
      { name: 'New', category: 'Proposed' },
      { name: 'Active', category: 'InProgress' },
      { name: 'Closed', category: 'Completed' },
    ];
    const me = { email: 'Me@x.com' };
    expect(pickUpFields({ state: 'New' }, states, me)).toEqual({ state: 'Active', assignee: 'Me@x.com' });
    expect(pickUpFields({ state: 'Active', assignedTo: { email: 'me@x.com' } }, states, me)).toEqual({});
    expect(pickUpFields({ state: 'Closed', assignedTo: { email: 'other@x.com' } }, states, me)).toEqual({ assignee: 'Me@x.com' });
    expect(
      pickUpFields({ state: 'To Do' }, [
        { name: 'To Do', category: 'Proposed' },
        { name: 'In Progress', category: 'InProgress' },
      ]),
    ).toEqual({ state: 'In Progress' });
  });

  it('moves a task to review while its pull request is reviewed, then closes it with no remaining work', () => {
    // Given the Task states of the team's process
    const states = [
      { name: 'New', category: 'Proposed' },
      { name: 'Active', category: 'InProgress' },
      { name: 'Reviewing', category: 'InProgress' },
      { name: 'Closed', category: 'Completed' },
      { name: 'Removed', category: 'Removed' },
    ];

    // Then review goes to the state named like Review; closing clears the remaining work and fills the completed work when empty
    expect(progressFields({ state: 'Active' }, states, 'review')).toEqual({ state: 'Reviewing' });
    expect(progressFields({ state: 'Reviewing', originalEstimate: 4, remainingWork: 1 }, states, 'closed')).toEqual({
      remainingWork: '0',
      completedWork: '4',
      state: 'Closed',
    });
    expect(progressFields({ state: 'Active', completedWork: 3 }, states, 'closed')).toEqual({ remainingWork: '0', state: 'Closed' });
    // Finished or removed tasks are left alone
    expect(progressFields({ state: 'Closed' }, states, 'review')).toEqual({});
    expect(progressFields({ state: 'Removed' }, states, 'closed')).toEqual({});
    // Without a review state, the area's state after a pull request is used
    const agile = [
      { name: 'Active', category: 'InProgress' },
      { name: 'Resolved', category: 'Resolved' },
      { name: 'Done', category: 'Completed' },
    ];
    expect(progressFields({ state: 'Active' }, agile, 'review', 'Resolved')).toEqual({ state: 'Resolved' });
    expect(progressFields({ state: 'Resolved' }, agile, 'closed')).toEqual({
      remainingWork: '0',
      completedWork: '0',
      state: 'Done',
    });
  });

  it('merges only when approved, green, mergeable and without open threads', () => {
    expect(mergeBlockers(pr())).toEqual([]);
    expect(mergeBlockers(pr({ reviewDecision: null, checks: null }))).toEqual([]);
    expect(mergeBlockers(pr({ reviewDecision: 'REVIEW_REQUIRED', checks: 'PENDING', mergeable: 'CONFLICTING', threads: [thread('t', false, 'x')] }))).toEqual([
      'required approvals are missing',
      'checks are pending',
      'it has conflicts',
      '1 review thread(s) are unresolved',
    ]);
    expect(mergeBlockers(pr({ state: 'MERGED' }))[0]).toBe('the pull request is merged');
  });

  it('waits for a requested Copilot review before merging', () => {
    expect(mergeBlockers(pr({ pendingReviewers: ['copilot-pull-request-reviewer'] }))).toEqual(['the Copilot review is not posted yet']);
    expect(mergeBlockers(pr({ pendingReviewers: ['teammate'] }))).toEqual([]);
  });

  it('addresses the conversation comments of people posted after the last auto-pilot answer', () => {
    const c = (key: string, at: string, body: string, bot = false) => ({ key, author: bot ? 'sonar[bot]' : 'dev', bot, body, url: 'u', at });
    const state = pr({
      comments: [
        c('comment:1', '2026-11-01T00:00:00Z', 'Old remark'),
        c('comment:2', '2026-11-02T00:00:00Z', `Answered.\n\n${AUTOPILOT_SIGNATURE}`),
        c('review:3', '2026-11-03T00:00:00Z', 'Please add logging'),
        c('comment:4', '2026-11-03T00:00:01Z', 'Quality gate failed', true),
        c('comment:5', '2026-11-04T00:00:00Z', 'Also rename the class'),
      ],
    });
    expect(commentsToAddress(state).map((x) => x.key)).toEqual(['review:3', 'comment:5']);
    expect(commentsToAddress(pr({ comments: [c('comment:1', '2026-11-01T00:00:00Z', 'Fix the typo')] })).map((x) => x.key)).toEqual(['comment:1']);
  });
});
