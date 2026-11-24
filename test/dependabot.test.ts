import { describe, expect, it } from 'vitest';
import { dependabotPrompt, dependabotPrs, findMonitoring, githubSlug } from '../server/dependabot/service.js';

describe('dependabot', () => {
  it('reads owner and repo from GitHub urls', () => {
    expect(githubSlug('https://github.com/acme/Acme.Core.Mail.git')).toEqual({ owner: 'acme', repo: 'Acme.Core.Mail' });
    expect(githubSlug('git@github.com:acme/app')).toEqual({ owner: 'acme', repo: 'app' });
    expect(githubSlug('https://dev.azure.com/org/project/_git/repo')).toBeUndefined();
  });

  it('keeps only Dependabot pull requests and flags the ones already prefixed', () => {
    // Given pull requests from Dependabot and from a human
    const pulls = [
      { number: 1, title: 'Bump x from 1 to 2', html_url: 'u1', created_at: 'd', user: { login: 'dependabot[bot]' } },
      { number: 2, title: 'AB#123 Bump y from 1 to 2', html_url: 'u2', created_at: 'd', user: { login: 'dependabot[bot]' } },
      { number: 3, title: 'Feature', html_url: 'u3', created_at: 'd', user: { login: 'alice' } },
    ];

    // When filtering them
    const prs = dependabotPrs('acme/app', pulls);

    // Then the human one is dropped and the prefixed one is linked
    expect(prs.map((p) => [p.number, p.linked])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it('picks the Monitoring task of the sprint', () => {
    const wi = (id: number, title: string, type = 'Task', extra: object = {}) => ({ id, title, type, state: 'Active', url: '', source: 'sprint' as const, ...extra });
    expect(findMonitoring([wi(1, 'Fix monitoring alerts'), wi(2, 'Monitoring', 'User Story'), wi(3, 'Monitoring'), wi(4, 'Monitoring', 'Task', { context: true })])?.id).toBe(3);
    expect(findMonitoring([wi(1, 'Other')])).toBeUndefined();
  });

  it('gives the agent the sprint, the Monitoring item and every pull request', () => {
    const area = { name: 'a', organization: 'org', project: 'Proj', team: 'Team', areaPath: 'Proj\\Team', workItemTypes: [], stateAfterPullRequest: '' };
    const monitoring = { id: 42, title: 'Monitoring', type: 'Task', state: 'Active', url: 'u', source: 'sprint' as const, iterationPath: 'Proj\\S1' };
    const prompt = dependabotPrompt(area, { name: 'S1' }, monitoring, [{ repo: 'acme/app', number: 7, title: 'Bump z', url: 'https://github.com/acme/app/pull/7', createdAt: 'd', linked: false }]);
    expect(prompt).toContain('acme/app #7: Bump z');
    expect(prompt).toContain('child of #42');
    expect(prompt).toContain('project Proj');
  });
});
