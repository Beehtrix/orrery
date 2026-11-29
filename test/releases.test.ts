import { describe, expect, it } from 'vitest';
import { deployTaskEnv, deployTaskTitle, evaluateRelease, findDeployTask } from '../server/deploy/releases.js';

const pr = (repo: string, tag?: string, merged = true) => ({ repo, tag, merged });
const components = (repo: string): string[] => (repo.endsWith('Acme.Billing.Api') ? ['billing-api'] : []);

describe('deployTaskEnv', () => {
  it.each([
    ['Deploy to stg', 'stg'],
    ['Deploy to staging', 'stg'],
    ['Deploy to prd', 'prd'],
    ['Deploy VendorExperience MFE to Production', 'prd'],
    ['Deploy', undefined],
    ['Technical test', undefined],
    ['Implement the stg deploy', undefined],
  ])('%s -> %s', (title, env) => {
    expect(deployTaskEnv(title)).toBe(env);
  });
});

describe('deployTaskTitle', () => {
  it('names the task so deployTaskEnv recognizes it', () => {
    expect(deployTaskEnv(deployTaskTitle('stg'))).toBe('stg');
    expect(deployTaskEnv(deployTaskTitle('prd'))).toBe('prd');
  });
});

describe('findDeployTask', () => {
  const tasks = [
    { id: 10, title: 'Deploy to stg', state: 'Closed' },
    { id: 12, title: 'Deploy to prd', state: 'New' },
    { id: 14, title: 'Deploy to staging', state: 'Active' },
    { id: 16, title: 'Technical test', state: 'New' },
  ];

  it('prefers the open task of the environment', () => {
    expect(findDeployTask(tasks, 'stg')?.id).toBe(14);
  });

  it('falls back to the most recent closed one', () => {
    expect(findDeployTask([tasks[0], { id: 11, title: 'Deploy to stg', state: 'Closed' }], 'stg')?.id).toBe(11);
  });

  it('finds nothing when the story has no task for the environment', () => {
    expect(findDeployTask([tasks[0], tasks[3]], 'prd')).toBeUndefined();
  });
});

describe('evaluateRelease', () => {
  const states = { 'billing-api': { stg: 'v1.228.170', prd: 'v1.228.100' } };
  const open = { id: 11, title: 'Deploy to stg', state: 'New' };

  it('blinks when released in staging while the deploy subtask is open', () => {
    // Given a merged PR tagged v1.228.167 and staging at v1.228.170
    const s = evaluateRelease({ prs: [pr('o/Acme.Billing.Api', 'v1.228.167')], components, states, deployTasks: [open] });

    // Then it is in staging, not production, and explains the blink
    expect(s.releases).toEqual([{ repo: 'o/Acme.Billing.Api', tag: 'v1.228.167', stg: true, prd: false }]);
    expect(s.blink).toContain('Already released in staging (v1.228.167)');
    expect(s.blink).toContain('#11');
  });

  it('does not blink once the deploy subtask is closed, or when it does not exist', () => {
    const prs = [pr('o/Acme.Billing.Api', 'v1.228.167')];
    expect(evaluateRelease({ prs, components, states, deployTasks: [{ ...open, state: 'Closed' }] }).blink).toBeUndefined();
    expect(evaluateRelease({ prs, components, states, deployTasks: [] }).blink).toBeUndefined();
  });

  it('does not blink for the environment where the tag is not released', () => {
    const s = evaluateRelease({
      prs: [pr('o/Acme.Billing.Api', 'v1.228.167')],
      components,
      states,
      deployTasks: [{ id: 12, title: 'Deploy to prd', state: 'New' }],
    });
    expect(s.prd).toBe(false);
    expect(s.blink).toBeUndefined();
  });

  it('keeps the newest tag per repository and counts PRs without a tag', () => {
    const s = evaluateRelease({
      prs: [
        pr('o/Acme.Billing.Api', 'v1.228.150'),
        pr('o/Acme.Billing.Api', 'v1.228.167'),
        pr('o/Acme.Billing.Api'),
        pr('o/Acme.Billing.Api', 'v9.0.0', false),
      ],
      components,
      states,
      deployTasks: [],
    });
    expect(s.releases.map((r) => r.tag)).toEqual(['v1.228.167']);
    expect(s.merged).toBe(3);
    expect(s.untagged).toBe(1);
  });

  it('needs every repository released before the item counts as released', () => {
    const s = evaluateRelease({ prs: [pr('o/Acme.Billing.Api', 'v1.228.167'), pr('o/Other', 'v2.0.0')], components, states, deployTasks: [open] });
    expect(s.stg).toBe(false);
    expect(s.blink).toBeUndefined();
  });
});
