import { describe, expect, it } from 'vitest';
import { pipelinePosition, type TimelineRecord } from '../server/deploy/ado.js';
import { releaseDecision } from '../server/deploy/service.js';
import { type CheckInfo, checksState, type GqlContext, latestChecks, type PrState, prProgress } from '../server/flows/github.js';
import { DEFAULT_TEMPLATES, expandTemplate } from '../server/flows/types.js';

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
  checks: 'PENDING',
  checkRuns: [],
  threads: [],
  comments: [],
  pendingReviewers: [],
  ...over,
});

const check = (name: string, state: CheckInfo['state'], url?: string): CheckInfo => ({ name, state, url });

describe('checks of a pull request', () => {
  const run = (databaseId: number, name: string, status: string, conclusion: string | null): GqlContext => ({
    __typename: 'CheckRun',
    databaseId,
    name,
    status,
    conclusion,
    detailsUrl: null,
    checkSuite: null,
  });

  it('keeps only the latest run of a re-run check, so an old failure does not fail the checks', () => {
    // Given a title check that failed, then passed when re-run, and a build still running
    const contexts = [run(1, 'Validate title', 'COMPLETED', 'FAILURE'), run(5, 'Validate title', 'COMPLETED', 'SUCCESS'), run(3, 'Build', 'IN_PROGRESS', null)];

    // When the checks are read
    const checks = latestChecks(contexts);

    // Then the title check passed and the checks are pending, not failed
    expect(checks).toEqual([
      { name: 'Validate title', state: 'success', url: undefined, actionsJobId: undefined },
      { name: 'Build', state: 'running', url: undefined, actionsJobId: undefined },
    ]);
    expect(checksState(checks)).toBe('PENDING');
  });

  it.each([
    [[], null],
    [[check('a', 'success'), check('b', 'neutral')], 'SUCCESS'],
    [[check('a', 'failure'), check('b', 'running')], 'FAILURE'],
    [[check('a', 'success'), check('b', 'queued')], 'PENDING'],
  ] as [CheckInfo[], string | null][])('rolls %j up to %s', (checks, expected) => {
    expect(checksState(checks)).toBe(expected);
  });
});

describe('process tasks in a flow', () => {
  const tasks = [
    { id: 1, title: 'Add the endpoint', repo: 'r' },
    { id: 2, title: 'Technical test', repo: 'r' },
    { id: 3, title: 'Deploy to stg', repo: 'r' },
    { id: 4, title: 'Tasking', repo: 'r' },
  ];

  it('never codes them; the story steps of the template cover them', () => {
    // Given the standard template, which has the technical test and deploy steps for the story
    // When it is expanded with process tasks
    const steps = expandTemplate(DEFAULT_TEMPLATES[0].steps, tasks, 10);

    // Then only the real task is coded
    expect(steps.map((s) => `${s.kind}:${s.taskId}`)).toEqual([
      'implement:1',
      'pr-review:1',
      'test-local:1',
      'merge:1',
      'wait-dev:10',
      'technical-test:10',
      'deploy-stg:10',
    ]);
  });

  it('gives them their test or deploy step when the template has none, in release order', () => {
    // Given the code-only template
    // When it is expanded with the deploy task before the test task
    const steps = expandTemplate(DEFAULT_TEMPLATES[1].steps, [tasks[0], tasks[2], tasks[1]], 10);

    // Then the process tasks get a test then a deploy step after the coding
    expect(steps.map((s) => `${s.kind}:${s.taskId}`)).toEqual(['implement:1', 'pr-review:1', 'merge:1', 'technical-test:2', 'deploy-stg:3']);
  });

  it('places them among the story steps by release order', () => {
    // Given a template with a dev wait and a staging deploy for the story, but no technical test
    const template = [
      { kind: 'implement' as const, scope: 'each-task' as const },
      { kind: 'wait-dev' as const, scope: 'once' as const },
      { kind: 'deploy-stg' as const, scope: 'once' as const },
    ];

    // When it is expanded
    const steps = expandTemplate(template, tasks, 10);

    // Then the technical test runs once dev has the build, before the staging deploy
    expect(steps.map((s) => `${s.kind}:${s.taskId}`)).toEqual(['implement:1', 'wait-dev:10', 'technical-test:2', 'deploy-stg:10']);
  });
});

describe('release decision (as the Deploy dialog checks)', () => {
  it.each([
    ['stg', 'v1.2.3', { dev: 'v1.2.2', stg: 'v1.2.0' }, 'wait'],
    ['stg', 'v1.2.3', { dev: 'v1.2.3', stg: 'v1.2.0' }, 'start'],
    ['stg', 'v1.2.3', { dev: 'v1.2.5', stg: 'v1.2.4' }, 'already'],
    ['prd', 'v1.2.3', { stg: 'v1.2.1', prd: 'v1.2.0' }, 'wait'],
    ['prd', undefined, { stg: 'v1.2.1', prd: 'v1.2.1' }, 'already'],
    ['prd', undefined, { stg: 'v1.2.1', prd: 'v1.2.4' }, 'already'],
    ['stg', undefined, { dev: 'v1.2.5', stg: 'v1.2.4' }, 'start'],
    ['stg', 'v1.2.3', { stg: 'v1.2.0' }, 'wait'],
  ] as const)('%s with task tag %s and %j: %s', (env, taskTag, state, kind) => {
    expect(releaseDecision(env, taskTag, state).kind).toBe(kind);
  });
});

describe('step progress', () => {
  it('summarizes the checks and lists the open ones, failures first, with where the running ones are', async () => {
    // Given a pull request with finished, failed, running and queued checks
    const state = pr({
      checkRuns: [check('lint', 'success'), check('build', 'running', 'u1'), check('e2e', 'queued'), check('unit', 'failure', 'u2'), check('docs', 'neutral')],
    });

    // When its progress is read
    const p = await prProgress(state, async (c) => (c.name === 'build' ? 'Run tests' : undefined));

    // Then
    expect(p.summary).toBe('Checks 3/5 done, 1 failed');
    expect(p.items).toEqual([
      { label: 'unit', state: 'failure', detail: undefined, url: 'u2' },
      { label: 'build', state: 'running', detail: 'Run tests', url: 'u1' },
      { label: 'e2e', state: 'queued', detail: undefined, url: undefined },
    ]);
  });

  it('shows the place in the merge queue and the queue checks', async () => {
    // Given a queued pull request
    const state = pr({ queue: { position: 2, state: 'AWAITING_CHECKS', etaSec: 360, checks: [check('merge group build', 'running')] } });

    // When its progress is read
    const p = await prProgress(state);

    // Then
    expect(p.summary).toBe('Merge queue position 2 (awaiting checks), about 6 min to merge; queue checks 0/1 done');
    expect(p.items.map((i) => i.label)).toEqual(['merge group build']);
  });

  it('tells the stage, job and task an Azure pipeline is on, or the approval it waits for', () => {
    // Given pipeline timelines
    const rec = (id: string, type: string, name: string, state: TimelineRecord['state'], parentId?: string): TimelineRecord => ({
      id,
      type,
      name,
      state,
      parentId,
    });
    const running = [
      rec('s1', 'Stage', 'Build', 'completed'),
      rec('s2', 'Stage', 'Release', 'inProgress'),
      rec('p2', 'Phase', 'Release', 'inProgress', 's2'),
      rec('j2', 'Job', 'Update tags', 'inProgress', 'p2'),
      rec('t2', 'Task', 'Create PR', 'inProgress', 'j2'),
    ];
    const approval = [rec('s3', 'Stage', 'Deploy', 'pending'), rec('c3', 'Checkpoint', 'Checkpoint', 'inProgress', 's3')];

    // When / Then
    expect(pipelinePosition(running)).toBe('Release › Update tags › Create PR');
    expect(pipelinePosition(approval)).toBe('waiting for approval of Deploy');
    expect(pipelinePosition([])).toBeUndefined();
  });
});
