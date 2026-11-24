import { describe, expect, it } from 'vitest';
import { matchingPrs, type SearchItem } from '../server/reviews/service.js';

const item = (number: number, login: string, extra: Partial<SearchItem> = {}): SearchItem => ({
  number,
  title: `PR ${number}`,
  html_url: `https://github.com/acme/app/pull/${number}`,
  created_at: 'd',
  repository_url: 'https://api.github.com/repos/acme/app',
  user: { login },
  ...extra,
});

describe('review requests', () => {
  it('keeps the watched authors, skips drafts and your own pull requests', () => {
    // Given pull requests waiting for the team, from teammates, another author, a draft and yourself
    const items = [item(1, 'Alice'), item(2, 'bob'), item(3, 'carol'), item(4, 'alice', { draft: true }), item(5, 'me')];

    // When filtering them for teammates alice, carol and me
    const prs = matchingPrs('acme/raven', items, { authors: ['alice', 'carol', 'me'], includeDrafts: false }, 'Me');

    // Then only the ready ones of the other teammates remain
    expect(prs.map((p) => [p.number, p.repo, p.teams])).toEqual([
      [1, 'acme/app', ['acme/raven']],
      [3, 'acme/app', ['acme/raven']],
    ]);
  });

  it('watches every author when none is listed, drafts included on demand', () => {
    const prs = matchingPrs('acme/raven', [item(1, 'bob'), item(2, 'carol', { draft: true })], { authors: [], includeDrafts: true });
    expect(prs.map((p) => [p.number, p.draft])).toEqual([
      [1, false],
      [2, true],
    ]);
  });
});
