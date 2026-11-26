import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { matchingPrs, reviews, searchQueries, type SearchItem, watchedAuthors } from '../server/reviews/service.js';
import { settings } from '../server/settings.js';
import { initVault } from '../server/vault.js';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-reviews-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

const item = (number: number, login: string, extra: Partial<SearchItem> = {}): SearchItem => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  createdAt: 'd',
  isDraft: false,
  repository: { nameWithOwner: 'acme/app' },
  author: { login },
  ...extra,
});

const members = new Map([
  ['acme/raven', ['Alice_acme', 'bob', 'Me']],
  ['acme/owl', ['bob', 'dave']],
]);

describe('team pull requests', () => {
  it('watches every team member but you when no author is listed', () => {
    expect([...watchedAuthors([], members, 'me')]).toEqual([
      ['alice_acme', ['acme/raven']],
      ['bob', ['acme/raven', 'acme/owl']],
      ['dave', ['acme/owl']],
    ]);
  });

  it('watches only the listed authors, members of a team or not', () => {
    expect([...watchedAuthors(['Bob', 'carol', 'me'], members, 'Me')]).toEqual([
      ['bob', ['acme/raven', 'acme/owl']],
      ['carol', []],
    ]);
  });

  it('searches by author in the orgs of the teams, whoever the reviewers are', () => {
    const authors = Array.from({ length: 25 }, (_, i) => `u${i}`);
    const queries = searchQueries({ teams: ['acme/raven', 'acme/owl', 'globex/x'], repos: [], includeDrafts: false }, authors);
    expect(queries).toHaveLength(2);
    expect(queries[1]).toBe('is:pr is:open archived:false org:acme org:globex author:u20 author:u21 author:u22 author:u23 author:u24 draft:false sort:created-desc');
    expect(queries[0]).not.toContain('review-requested');
    expect(searchQueries({ teams: ['acme/raven'], repos: [], includeDrafts: true }, [])).toEqual([]);
  });

  it('searches only the whitelisted repositories when there are some', () => {
    const queries = searchQueries({ teams: ['acme/raven'], repos: ['acme/app', 'globex/api'], includeDrafts: true }, ['bob']);
    expect(queries).toEqual(['is:pr is:open archived:false repo:acme/app repo:globex/api author:bob sort:created-desc']);
  });

  it('marks who approved, by their latest review only', () => {
    const reviews = (...nodes: [string, string | null][]) => ({ nodes: nodes.map(([state, login]) => ({ state, author: login ? { login } : null })) });
    const prs = matchingPrs(
      [
        item(1, 'bob', { latestOpinionatedReviews: reviews(['APPROVED', 'Me'], ['CHANGES_REQUESTED', 'dave'], ['APPROVED', 'alice_acme'], ['DISMISSED', 'eve'], ['APPROVED', null]) }),
        item(2, 'bob'),
      ],
      watchedAuthors([], members),
      false,
    );
    expect(prs.map((p) => p.approvedBy)).toEqual([['Me', 'alice_acme'], []]);
  });

  it('keeps the watched authors with their teams, skips drafts', () => {
    // Given open pull requests from teammates, another author and a draft
    const items = [item(1, 'Alice_acme'), item(2, 'eve'), item(3, 'carol'), item(4, 'alice_acme', { isDraft: true })];

    // When filtering them for alice and carol
    const prs = matchingPrs(items, watchedAuthors(['alice_acme', 'carol'], members), false);

    // Then only the ready ones of the watched authors remain
    expect(prs.map((p) => [p.number, p.repo, p.teams])).toEqual([
      [1, 'acme/app', ['acme/raven']],
      [3, 'acme/app', []],
    ]);
  });

  it('includes drafts on demand', () => {
    const prs = matchingPrs([item(1, 'bob'), item(2, 'dave', { isDraft: true })], watchedAuthors([], members), true);
    expect(prs.map((p) => [p.number, p.draft])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it('ignores chosen pull requests until restored, across filter changes', () => {
    // Given three open pull requests
    const open = matchingPrs([item(1, 'bob'), item(2, 'bob'), item(3, 'dave')], watchedAuthors([], members), false);
    settings.set('reviews.state.v2', { prs: open });

    // When ignoring two of them, then changing the filters
    reviews.ignore([open[0].url, open[2].url], true);
    reviews.saveConfig({ enabled: false, teams: ['acme/raven'] });
    settings.set('reviews.state.v2', { prs: open });

    // Then they stay apart from the list
    let view = reviews.view();
    expect(view.prs.map((p) => p.number)).toEqual([2]);
    expect(view.ignored.map((p) => p.number)).toEqual([1, 3]);

    // And restoring one brings it back
    view = reviews.ignore([open[0].url], false);
    expect(view.prs.map((p) => p.number)).toEqual([1, 2]);
    expect(view.ignored.map((p) => p.number)).toEqual([3]);
  });

  it('rejects anything but a GitHub pull request URL', () => {
    expect(() => reviews.ignore(['https://evil.example/acme/app/pull/1'], true)).toThrow(/Invalid pull request URL/);
  });
});
