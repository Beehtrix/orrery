import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  guessComponents,
  isApproved,
  matchContributors,
  parseComponentValues,
  parseContributors,
  parseReleaseLink,
  type PrInfo,
  releaseBranch,
  releaseNumberInTitle,
  releaseTagOf,
  sameVersion,
} from '../server/deploy/ado.js';
import { teamsCard } from '../server/chat.js';
import { approvalWarning, prStep, releaseMessage, rolloutFromLogs, rolloutStart, type Deployment } from '../server/deploy/service.js';

const YAML = `parameters:
- name: component
  type: string
  default: orders-hub
  values:
  - ecommerce
  - billing-api
  - orders-hub
  - 'admin-center'

- name: releaseNumber
  type: string
  default: ''
  values:
  - nope
`;

const COMPONENTS = ['ecommerce', 'billing-api', 'orders-hub', 'admin-center', 'reseller-bff', 'integration-hub'];

describe('rolloutFromLogs', () => {
  const now = Date.parse('2026-11-18T21:16:00Z');
  const row = (tag: string, at: string, field: 'image_tag' | 'version' = 'image_tag') => ({ service: 'billing-api', [field]: tag, last_seen: at });

  it('waits while the old pod still logs', () => {
    const r = rolloutFromLogs(['billing-api'], 'v1.228.167', [row('v1.228.167', '2026-11-18T21:15:14Z'), row('v1.228.162', '2026-11-18T21:14:00Z')], now);
    expect(r.ok).toBe(false);
    expect(r.detail).toBe('billing-api: v1.228.167 started, v1.228.162 still running');
  });

  it('is done once only the new tag logs', () => {
    const r = rolloutFromLogs(['billing-api'], 'v1.228.167', [row('v1.228.167', '2026-11-18T21:15:14Z'), row('v1.228.162', '2026-11-18T21:10:15Z')], now);
    expect(r.ok).toBe(true);
    expect(r.versions).toEqual([{ service: 'billing-api', version: 'v1.228.167' }]);
  });

  it('is done when a later tag, which includes the expected one, is running', () => {
    // Given the environment already moved past the release tag
    const r = rolloutFromLogs(['billing-api'], 'v1.228.186', [row('v1.228.187', '2026-11-18T21:15:14Z'), row('v1.228.180', '2026-11-18T21:05:00Z')], now);

    // Then the rollout counts as done, reporting the tag that runs
    expect(r.ok).toBe(true);
    expect(r.detail).toBe('billing-api: v1.228.187 (includes v1.228.186) running');
    expect(r.versions).toEqual([{ service: 'billing-api', version: 'v1.228.187' }]);
  });

  it('reads version when there is no image tag, and reports missing logs', () => {
    expect(rolloutFromLogs(['billing-api'], '1.228.167', [row('1.228.167', '2026-11-18T21:15:00Z', 'version')], now).ok).toBe(true);
    expect(rolloutFromLogs(['billing-api'], 'v1.228.167', [], now).detail).toContain('no logs');
    expect(rolloutFromLogs(['billing-api'], 'v1.228.167', [row('v1.228.162', '2026-11-18T21:15:00Z')], now).detail).toBe('billing-api: still v1.228.162');
  });

  it.each([
    ['no versioned logs at all', [], false, false],
    ['no versioned logs at all', [], true, true],
    ['only an old tag, quiet for a while', [row('v1.228.162', '2026-11-18T20:40:00Z')], true, true],
    ['only an old tag, quiet for a while', [row('v1.228.162', '2026-11-18T20:40:00Z')], false, false],
    ['an old tag still logging', [row('v1.228.162', '2026-11-18T21:15:00Z')], true, false],
  ])('quiet services: %s, the GitOps repository has the tag: %s', (_, rows, trustGit, ok) => {
    // Given dev services that log rarely or without an image tag
    // When the GitOps repository already has the tag (or a later one)
    // Then the rollout counts as done unless an older tag still logs
    expect(rolloutFromLogs(['billing-api'], 'v1.228.167', rows, now, trustGit).ok).toBe(ok);
  });
});

describe('deploy helpers', () => {
  it('reads the allowed components of the release pipeline', () => {
    expect(parseComponentValues(YAML)).toEqual(['ecommerce', 'billing-api', 'orders-hub', 'admin-center']);
    expect(parseComponentValues('parameters: []')).toEqual([]);
  });

  it.each([
    ['Acme.Billing.Api', ['billing-api']],
    ['acme/Acme.Orders.Hub', ['orders-hub']],
    ['Acme.Admin.Center', ['admin-center']],
    ['Acme.Unknown.Thing', []],
  ])('guesses the component of %s', (repo, expected) => {
    expect(guessComponents(repo, COMPONENTS)).toEqual(expected);
  });

  it('compares image tags', () => {
    expect(compareVersions('v1.228.167', 'v1.228.162')).toBeGreaterThan(0);
    expect(compareVersions('v1.9.0', 'v1.10.0')).toBeLessThan(0);
    expect(sameVersion('v4.37.31', '4.37.31')).toBe(true);
    expect(sameVersion('', '4.37.31')).toBe(false);
  });

  it('requires every reviewer to approve when the PR lists no contributors', () => {
    const pr = {
      id: 1,
      title: '',
      status: 'active',
      url: 'u',
      contributors: [],
      reviewers: [
        { name: 'A', email: 'a', vote: 10, required: true },
        { name: 'B', email: 'b', vote: 0, required: false },
      ],
    };
    expect(isApproved(pr)).toBe(false);
    expect(approvalWarning({ pr, approved: false })).toBe('Waiting for the approval of: B.');
    expect(isApproved({ ...pr, reviewers: [pr.reviewers[0], { ...pr.reviewers[1], vote: 5 }] })).toBe(true);
    expect(isApproved({ ...pr, reviewers: [] })).toBe(false);
  });

  it('reads the contributors checklist of the changelog', () => {
    const text =
      '## Changelogs\n|a|b|\n\n## Contributors 🏋️‍♂️\n- [ ] Charles-Etienne Carriere\n- [x] Ann Smith\n- [ ] Christophe Chenel\n\n## Other\n- [ ] Not me';
    expect(parseContributors(text)).toEqual([
      { name: 'Charles-Etienne Carriere', checked: false },
      { name: 'Ann Smith', checked: true },
      { name: 'Christophe Chenel', checked: false },
    ]);
    expect(parseContributors('no list')).toEqual([]);
  });

  it('waits for every contributor, approved by vote or ticked box', () => {
    const reviewers = [{ name: 'Christophe Chenel', email: 'cc@x', vote: 10, required: false }];
    const contributors = matchContributors(
      [
        { name: 'Charles-Etienne Carriere', checked: false },
        { name: 'Christophe Chenel', checked: false },
        { name: 'Ann Smith', checked: true },
      ],
      reviewers,
    );
    expect(contributors.map((c) => c.approved)).toEqual([false, true, true]);
    const pr = { id: 1, title: '', status: 'active', url: 'u', reviewers, contributors };
    expect(isApproved(pr)).toBe(false);
    expect(approvalWarning({ pr, approved: false })).toBe('Waiting for the approval of: Charles-Etienne Carriere.');
    expect(isApproved({ ...pr, contributors: contributors.map((c) => ({ ...c, approved: true })) })).toBe(true);
    expect(isApproved({ ...pr, reviewers: [{ ...reviewers[0], vote: -10 }], contributors: contributors.map((c) => ({ ...c, approved: true })) })).toBe(false);
  });

  it('builds a Teams announcement mentioning the contributors', () => {
    const d = {
      env: 'stg',
      component: 'orders-hub',
      releaseTag: 'v4.37.31',
      previousTag: 'v4.37.20',
      workItemId: 42,
      pr: {
        id: 7,
        title: '',
        status: 'active',
        url: 'https://pr/7',
        reviewers: [{ name: 'Ann', email: 'ann@x', vote: 0, required: false }],
        contributors: [
          { name: 'Ann', approved: false, vote: 0 },
          { name: 'Bob', approved: false },
        ],
      },
    } as Deployment;
    const { title, text, people } = releaseMessage(d, [{ name: 'Ann', email: 'ann@x' }, { name: 'Bob', email: 'bob@x' }, { name: 'Cy' }]);
    expect(title).toBe('orders-hub - stg - v4.37.31');
    expect(text).toContain('Release PR: https://pr/7');
    expect(text).toContain('Contributors: @Ann, @Bob, @Cy');
    expect(text).toContain('Work item: #42');
    expect(releaseMessage(d).people).toEqual([
      { name: 'Ann', email: 'ann@x' },
      { name: 'Bob', email: undefined },
    ]);

    const payload = teamsCard(title, text.replace('@Bob, ', ''), people, 'https://pr/7') as { type: string; attachments: { content: { type: string } }[] };
    // The card is the top-level body (workflows that post the whole body) and in attachments (webhook template).
    expect(payload.type).toBe('AdaptiveCard');
    expect(payload.attachments[0].content.type).toBe('AdaptiveCard');
    const card = JSON.stringify(payload);
    expect(card).toContain('orders-hub - stg - v4.37.31');
    expect(card).toContain('[https://pr/7](https://pr/7)');
    expect(card).toContain('<at>Ann</at>');
    expect(card).toContain('"mentioned":{"id":"ann@x","name":"Ann"}');
    // Removed from the text: not tagged. No e-mail: stays plain text.
    expect(card).not.toContain('bob@x');
    expect(card).toContain('@Cy');
  });

  it('tags the sign-off members on production only', () => {
    const d = {
      env: 'prd',
      component: 'pi-hub',
      releaseTag: 'v1',
      signOff: [
        { name: 'Po', email: 'po@x' },
        { name: 'Ann', email: 'ann@x' },
      ],
    } as Deployment;
    const { text, people } = releaseMessage(d, [{ name: 'Ann', email: 'ann@x' }]);
    expect(text).toContain('Sign-off: @Po, @Ann');
    expect(text).toContain('Please review and approve the PR.');
    expect(people).toEqual([
      { name: 'Ann', email: 'ann@x' },
      { name: 'Po', email: 'po@x' },
    ]);
    expect(releaseMessage({ ...d, env: 'stg' }, []).text).not.toContain('Sign-off');
  });
});

describe('watching a release from its link', () => {
  const cfg = { organization: 'contoso', project: 'Platform', repository: 'gitops-config' };

  it.each([
    ['https://dev.azure.com/contoso/Platform/_build/results?buildId=123456&view=results', { kind: 'run', runId: 123456 }],
    ['https://contoso.visualstudio.com/Platform/_build/results?buildId=42', { kind: 'run', runId: 42 }],
    ['https://dev.azure.com/contoso/Platform/_git/gitops-config/pullrequest/9876?_a=overview', { kind: 'pr', prId: 9876 }],
    ['  https://dev.azure.com/contoso/platform/_git/gitops-config/pullrequest/7  ', { kind: 'pr', prId: 7 }],
  ])('reads %s', (url, expected) => {
    expect(parseReleaseLink(url, cfg)).toEqual(expected);
  });

  it.each([
    ['not a link', /Paste the link/],
    ['https://github.com/org/repo/pull/1', /not an Azure DevOps link/],
    ['https://dev.azure.com/Other/Platform/_build/results?buildId=1', /Other\/Platform.*contoso\/Platform/],
    ['https://dev.azure.com/contoso/Platform/_git/Payments.Api/pullrequest/5', /in Payments.Api; release pull requests are in gitops-config/],
    ['https://dev.azure.com/contoso/Platform/_build?definitionId=1440', /release pipeline run/],
  ])('explains why %s cannot be watched', (url, message) => {
    expect(() => parseReleaseLink(url, cfg)).toThrow(message);
  });

  it('finds the environment and component of a release pull request', () => {
    expect(releaseBranch('refs/heads/payments-api-rc-stg', 'refs/heads/stg')).toEqual({ env: 'stg', component: 'payments-api' });
    expect(releaseBranch('pi-hub-release-prd', 'prd')).toEqual({ env: 'prd', component: 'pi-hub' });
    expect(releaseBranch('feature/x', 'stg')).toBeUndefined();
    expect(releaseBranch('pi-hub-rc-stg', 'prd')).toBeUndefined();
    expect(releaseBranch('-rc-stg', 'stg')).toBeUndefined();
  });

  it('reads the release number of a release pull request title', () => {
    expect(releaseNumberInTitle('payments-api - RC 1.228.194')).toBe('1.228.194');
    expect(releaseNumberInTitle('Release pi-hub v2.14.0 to prd')).toBe('2.14.0');
    expect(releaseNumberInTitle('Update the pipeline')).toBeUndefined();
  });

  it('counts the rollout of a release watched after its merge from when watching began', () => {
    const merged = Date.parse('2026-11-23T15:52:22Z');
    const watchedAt = Date.parse('2026-11-24T20:58:53Z');
    const watched = { from: 'pr' as const, url: '', startedAt: merged };
    expect(rolloutStart({ mergedAt: merged, createdAt: watchedAt, updatedAt: watchedAt, watched })).toBe(watchedAt);
    expect(rolloutStart({ mergedAt: watchedAt + 60_000, createdAt: watchedAt, updatedAt: watchedAt, watched })).toBe(watchedAt + 60_000);
    expect(rolloutStart({ mergedAt: merged, createdAt: merged - 60_000, updatedAt: watchedAt })).toBe(merged);
  });

  it('writes the release number in the style of the environment tags', () => {
    expect(releaseTagOf('1.228.167', 'v1.228.167')).toBe('v1.228.167');
    expect(releaseTagOf('1.228.168', 'v1.228.167')).toBe('v1.228.168');
    expect(releaseTagOf('2.0.1', '2.0.0')).toBe('2.0.1');
    expect(releaseTagOf('2.0.1')).toBe('2.0.1');
  });

  const pr = (status: string, votes: number[]): PrInfo => ({
    id: 1,
    title: 'Release',
    status,
    url: '',
    reviewers: votes.map((vote, i) => ({ name: `R${i}`, email: '', vote, required: false })),
    contributors: [],
  });

  it('describes where a release pull request stands', () => {
    expect(prStep(pr('completed', [10]))).toMatchObject({ step: 'merged' });
    expect(prStep(pr('abandoned', []))).toMatchObject({ step: 'abandoned' });
    expect(prStep(pr('active', [10, 5]))).toMatchObject({ step: 'ready-to-merge' });
    expect(prStep(pr('active', [10, 0, 0]))).toEqual({ step: 'awaiting-approval', detail: '1 of 3 reviewers approved' });
    expect(prStep(pr('active', [10, -5]))).toEqual({ step: 'awaiting-approval', detail: '1 reviewer waiting or rejected' });
  });
});
