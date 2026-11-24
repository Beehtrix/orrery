import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubTagForCommit, matchesTriggerPaths, parseComponentBuild } from '../server/deploy/ado.js';

vi.mock('../server/signin/signin.js', async (original) => ({ ...(await original<object>()), githubToken: () => 'token' }));

/** Fake repository: tags with the commit they point at, and how each tagged commit relates to the commit asked about. */
function fakeRepo(tags: Record<string, string>, relation: Record<string, 'ahead' | 'identical' | 'behind' | 'diverged'>): string[] {
  const compared: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const compare = /\/compare\/[^.]+\.\.\.(\w+)$/.exec(url);
      if (compare) {
        compared.push(compare[1]);
        return new Response(JSON.stringify({ status: relation[compare[1]] }), { status: 200 });
      }
      return new Response(JSON.stringify(Object.entries(tags).map(([name, sha]) => ({ name, commit: { sha } }))), { status: 200 });
    }),
  );

  return compared;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('githubTagForCommit', () => {
  it('uses the tag on the commit itself', async () => {
    // Given a tag on the merge commit
    const compared = fakeRepo({ 'v1.2.3': 'merge', 'v1.2.4': 'later' }, {});

    // When the tag is looked up
    // Then it is found without comparing commits
    expect(await githubTagForCommit('o/r', 'merge')).toBe('v1.2.3');
    expect(compared).toEqual([]);
  });

  it('takes the oldest tag that contains the commit when CI tagged a later commit', async () => {
    // Given tags on later commits, newer ones containing the merge commit and older ones behind it (a hotfix tag on another branch is skipped)
    fakeRepo(
      { 'v1.2.9': 'c9', 'v1.2.10': 'c10', 'v1.2.8': 'c8', 'v1.2.7': 'c7', 'v1.2.6': 'c6', 'v1.2.5': 'c5' },
      { c10: 'ahead', c9: 'ahead', c8: 'diverged', c7: 'ahead', c6: 'behind', c5: 'behind' },
    );

    // When the tag of the merge commit is looked up
    // Then the oldest containing tag is returned (numeric order: 1.2.10 is newer than 1.2.9)
    expect(await githubTagForCommit('o/r', 'merge')).toBe('v1.2.7');
  });

  it('is not tagged yet when the newest tag is behind the commit, and stops after one comparison', async () => {
    // Given a commit newer than every tag
    const compared = fakeRepo({ 'v1.2.4': 'c4', 'v1.2.3': 'c3' }, { c4: 'behind', c3: 'behind' });

    // When the tag is looked up
    // Then there is none, and older tags are not compared
    expect(await githubTagForCommit('o/r', 'merge')).toBeUndefined();
    expect(compared).toEqual(['c4']);
  });

  it('only looks at the tag series of the component when a prefix is given', async () => {
    // Given a repository tagging its server and bff separately, the bff tag being on the merge commit
    fakeRepo({ 'bff-v1.8.0': 'merge', 'server-v1.10.0': 'c10', 'server-v1.9.0': 'c9' }, { c10: 'ahead', c9: 'behind' });

    // When the server tag of the merge commit is looked up
    // Then the bff tag is ignored and the server tag containing it is found
    expect(await githubTagForCommit('o/r', 'merge', 'server-')).toBe('server-v1.10.0');
  });
});

const BUILD = `parameters:
  - name: x
pr: none
trigger:
  branches:
    include:
      - main
  paths:
    include:
      - src/Acme.Storefront/*
      - src/Kernel/*
      - src/global.json
      - .pipelines/storefront-server-build.yaml

pool:
  vmImage: 'ubuntu-latest'
stages:
  - stage: CI_CD
    jobs:
      - template: ci.yaml@tools
        parameters:
          tagFormat: 'server-v\${version}'
`;

describe('component build pipelines', () => {
  it('reads the tag series and trigger paths of a component build', () => {
    expect(parseComponentBuild(BUILD)).toEqual({
      tagPrefix: 'server-v',
      paths: ['src/Acme.Storefront/*', 'src/Kernel/*', 'src/global.json', '.pipelines/storefront-server-build.yaml'],
    });
    expect(parseComponentBuild('trigger:\n  - main\n')).toEqual({ tagPrefix: '', paths: [] });
  });

  it.each([
    ['src/Acme.Storefront/Acme.Storefront.Server/Program.cs', true],
    ['src/global.json', true],
    ['src/Acme.Storefront.BFF/Acme.Storefront.BFF.Server/Program.cs', false],
    ['README.md', false],
  ])('%s triggers the server build: %s', (file, expected) => {
    expect(matchesTriggerPaths(file, parseComponentBuild(BUILD).paths)).toBe(expected);
  });

  it('builds on any change without path filters', () => {
    expect(matchesTriggerPaths('anything.txt', [])).toBe(true);
  });
});
