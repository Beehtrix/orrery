import { bus, notify } from '../events.js';
import { type GqlContext, checksState, latestChecks } from '../flows/github.js';
import { settings } from '../settings.js';
import { checkGithub, githubToken } from '../signin/signin.js';
import { errorMessage } from '../util.js';

export interface ReviewWatchConfig {
  enabled: boolean;
  /** GitHub teams as org/team-slug: their orgs scope the search, their members are the default authors. */
  teams: string[];
  /** GitHub logins of the authors to watch; empty watches every member of the teams. */
  authors: string[];
  /** Whitelist as owner/repo: when set, only these repositories are searched instead of the teams' orgs. */
  repos: string[];
  includeDrafts: boolean;
  /** Browser notification for each new pull request. */
  notify: boolean;
  /** List them at the bottom of the Sessions panel. */
  panel: boolean;
}

export interface ReviewPr {
  /** Watched teams of the author. */
  teams: string[];
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  draft: boolean;
  /** Logins whose latest review approves the head commit. */
  approvedBy: string[];
  /** Approvals of an older commit: new commits since, so they may be dismissed or no longer count. */
  previouslyApprovedBy: string[];
  copilot: { status: CopilotStatus; unresolved: number };
  /** Overall state of the latest commit's checks; null without checks. */
  checks: 'success' | 'pending' | 'failure' | null;
}

/** in-progress: requested and not submitted yet; comments: reviewed, threads it opened still unresolved. */
export type CopilotStatus = 'not-started' | 'in-progress' | 'comments' | 'ready';

interface ReviewWatchState {
  lastCheckAt?: number;
  lastError?: string;
  me?: string;
  prs: ReviewPr[];
  /** Pull requests already notified; unset until the first check after a config change, which notifies nothing. */
  notified?: string[];
}

/** A pull request node of the GraphQL search. */
export interface SearchItem {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  isDraft: boolean;
  headRefOid: string;
  repository: { nameWithOwner: string };
  author?: { login: string } | null;
  latestOpinionatedReviews?: { nodes: { state: string; author?: { login: string } | null; commit?: { oid: string } | null }[] } | null;
  latestReviews?: { nodes: { author?: { login: string } | null }[] } | null;
  reviewRequests?: { nodes: { requestedReviewer?: { login?: string } | null }[] } | null;
  reviewThreads?: { nodes: { isResolved: boolean; comments: { nodes: { author?: { login: string } | null }[] } }[] } | null;
  commits?: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: GqlContext[] } } | null } }[] } | null;
}

/** Pages of 25: with reviews, threads and checks, 100 pull requests per page exceed GitHub's 10 s GraphQL timeout. */
const SEARCH = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 25, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number title url createdAt isDraft headRefOid
        repository { nameWithOwner }
        author { login }
        latestOpinionatedReviews(first: 50) { nodes { state author { login } commit { oid } } }
        latestReviews(first: 50) { nodes { author { login } } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on Bot { login } } } }
        reviewThreads(first: 100) { nodes { isResolved comments(first: 1) { nodes { author { login } } } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 60) { nodes {
          __typename
          ... on CheckRun { databaseId name status conclusion checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state }
        } } } } } }
      }
    }
  }
}`;
const MAX_PAGES = 8;

const CONFIG_KEY = 'reviews';
/** v2: searched by author; the old key held the team-review-requested results. */
const STATE_KEY = 'reviews.state.v2';
/** URLs of the pull requests hidden by the user; kept across filter changes. */
const IGNORED_KEY = 'reviews.ignored';
const MAX_IGNORED = 500;
const DEFAULT_CONFIG: ReviewWatchConfig = { enabled: false, teams: [], authors: [], repos: [], includeDrafts: false, notify: true, panel: true };
const POLL_MS = 60_000;
const AUTHORS_PER_SEARCH = 20;
const TEAM = /^[\w.-]+\/[\w.-]+$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const LOGIN = /^[\w-]+$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const isCopilot = (login?: string): boolean => /^copilot-pull-request-reviewer(\[bot\])?$/i.test(login ?? '');

export function approvals(i: SearchItem): Pick<ReviewPr, 'approvedBy' | 'previouslyApprovedBy'> {
  const approved = (i.latestOpinionatedReviews?.nodes ?? []).flatMap((r) => (r.state === 'APPROVED' && r.author ? [{ login: r.author.login, oid: r.commit?.oid }] : []));
  return {
    approvedBy: approved.filter((a) => a.oid === i.headRefOid).map((a) => a.login),
    previouslyApprovedBy: approved.filter((a) => a.oid !== i.headRefOid).map((a) => a.login),
  };
}

export function copilotReview(i: SearchItem): ReviewPr['copilot'] {
  const unresolved = (i.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved && isCopilot(t.comments.nodes[0]?.author?.login)).length;
  if ((i.reviewRequests?.nodes ?? []).some((n) => isCopilot(n.requestedReviewer?.login))) {
    return { status: 'in-progress', unresolved };
  }
  if (!unresolved && !(i.latestReviews?.nodes ?? []).some((r) => isCopilot(r.author?.login))) {
    return { status: 'not-started', unresolved };
  }
  return { status: unresolved ? 'comments' : 'ready', unresolved };
}

export function pipelineStatus(i: SearchItem): ReviewPr['checks'] {
  const state = checksState(latestChecks(i.commits?.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []));
  return state === 'SUCCESS' ? 'success' : state === 'FAILURE' ? 'failure' : state === 'PENDING' ? 'pending' : null;
}

/** Lower-case logins of the watched authors with their teams: the listed authors, or every team member when none is listed; never you (you cannot approve your own). */
export function watchedAuthors(authors: string[], members: Map<string, string[]>, me?: string): Map<string, string[]> {
  const logins = authors.length ? authors : [...members.values()].flat();
  const watched = new Map(logins.map((l) => [l.toLowerCase(), [] as string[]]));
  for (const [team, list] of members) {
    for (const login of list) {
      watched.get(login.toLowerCase())?.push(team);
    }
  }
  if (me) {
    watched.delete(me.toLowerCase());
  }
  return watched;
}

/** Searches for the open pull requests of the authors in the whitelisted repos, or else in the orgs; repeated repo:, org: or author: qualifiers match any of them. */
export function searchQueries(c: Pick<ReviewWatchConfig, 'teams' | 'repos' | 'includeDrafts'>, authors: string[]): string[] {
  const scope = c.repos.length ? c.repos.map((r) => `repo:${r}`) : [...new Set(c.teams.map((t) => `org:${t.split('/')[0]}`))];
  const queries: string[] = [];
  for (let i = 0; i < authors.length; i += AUTHORS_PER_SEARCH) {
    const who = authors.slice(i, i + AUTHORS_PER_SEARCH).map((a) => `author:${a}`);
    queries.push(['is:pr is:open archived:false', ...scope, ...who, ...(c.includeDrafts ? [] : ['draft:false']), 'sort:created-desc'].join(' '));
  }
  return queries;
}

/** The pull requests of a search worth a notification: watched authors, not drafts unless included. */
export function matchingPrs(items: SearchItem[], authors: Map<string, string[]>, includeDrafts: boolean): ReviewPr[] {
  return items
    .map((i) => ({
      teams: authors.get(i.author?.login.toLowerCase() ?? '') ?? [],
      repo: i.repository.nameWithOwner,
      number: i.number,
      title: i.title,
      url: i.url,
      author: i.author?.login ?? '',
      createdAt: i.createdAt,
      draft: i.isDraft,
      ...approvals(i),
      copilot: copilotReview(i),
      checks: pipelineStatus(i),
    }))
    .filter((p) => (includeDrafts || !p.draft) && authors.has(p.author.toLowerCase()));
}

function cleanList(values: unknown, pattern: RegExp, what: string): string[] {
  const list = (Array.isArray(values) ? values : []).map((v) => String(v).trim().replace(/^@/, '')).filter(Boolean);
  const bad = list.find((v) => !pattern.test(v));
  if (bad) {
    throw new Error(`Invalid ${what}: "${bad}".`);
  }
  return [...new Set(list)];
}

async function gh<T>(path: string, body?: unknown): Promise<T> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
  }
  const res = await fetch(`https://api.github.com${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orrery' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

async function searchPrs(q: string): Promise<SearchItem[]> {
  const items: SearchItem[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    type Page = { data?: { search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: SearchItem[] } }; errors?: { message: string }[] };
    const r: Page = await gh<Page>('/graphql', { query: SEARCH, variables: { q, after } });
    if (!r.data) {
      throw new Error(`GitHub: ${r.errors?.map((e) => e.message).join('; ') ?? 'empty search response'}`);
    }
    items.push(...r.data.search.nodes);
    if (!r.data.search.pageInfo.hasNextPage) {
      break;
    }
    after = r.data.search.pageInfo.endCursor;
  }
  return items;
}

/** Teams of the signed-in user, as org/team-slug. */
export async function myTeams(): Promise<{ id: string; name: string }[]> {
  const teams = await gh<{ name: string; slug: string; organization: { login: string } }[]>('/user/teams?per_page=100');
  return teams.map((t) => ({ id: `${t.organization.login}/${t.slug}`, name: t.name })).sort((a, b) => a.name.localeCompare(b.name));
}

const MAX_TEAM_PAGES = 5;

/** Every team visible in the organizations of your teams, yours flagged, to pick from. */
export async function orgTeams(): Promise<{ id: string; name: string; mine: boolean; description?: string }[]> {
  const mine = await myTeams();
  const orgs = [...new Set(mine.map((t) => t.id.split('/')[0]))];
  const lists = await Promise.all(
    orgs.map(async (org) => {
      const out: { id: string; name: string; description?: string }[] = [];
      for (let page = 1; page <= MAX_TEAM_PAGES; page++) {
        const list = await gh<{ name: string; slug: string; description?: string | null }[]>(`/orgs/${encodeURIComponent(org)}/teams?per_page=100&page=${page}`);
        out.push(...list.map((t) => ({ id: `${org}/${t.slug}`, name: t.name, description: t.description || undefined })));
        if (list.length < 100) {
          break;
        }
      }
      return out;
    }),
  );
  const mineIds = new Set(mine.map((t) => t.id));
  const all = new Map(lists.flat().map((t) => [t.id, { ...t, mine: mineIds.has(t.id) }]));
  for (const t of mine) {
    if (!all.has(t.id)) {
      all.set(t.id, { ...t, mine: true });
    }
  }
  return [...all.values()].sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
}

/** Whether the signed-in user can read the repository (owner/repo); the error otherwise. */
export async function repoAccessError(repo: string): Promise<string | undefined> {
  try {
    await gh(`/repos/${repo.split('/').map(encodeURIComponent).join('/')}`);
    return undefined;
  } catch (e) {
    return errorMessage(e);
  }
}

export function normalizeReviewConfig(input: Partial<ReviewWatchConfig>): ReviewWatchConfig {
  return {
    enabled: input.enabled === true,
    teams: cleanList(input.teams, TEAM, 'team (org/team-slug)'),
    authors: cleanList(input.authors, LOGIN, 'GitHub login'),
    repos: cleanList(input.repos, REPO, 'repository (owner/repo)'),
    includeDrafts: input.includeDrafts === true,
    notify: input.notify !== false,
    panel: input.panel !== false,
  };
}

async function teamLogins(team: string): Promise<string[]> {
  const [org, slug] = team.split('/');
  const members = await gh<{ login: string }[]>(`/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/members?per_page=100`);
  return members.map((m) => m.login);
}

export async function teamMembers(teams: string[]): Promise<string[]> {
  const lists = await Promise.all(cleanList(teams, TEAM, 'team (org/team-slug)').map(teamLogins));
  return [...new Set(lists.flat())].sort((a, b) => a.localeCompare(b));
}

function notifyReview(p: ReviewPr): void {
  notify({
    kind: 'review',
    title: `New pull request from ${p.author}`,
    body: `${p.repo} #${p.number}: ${p.title}`,
    link: p.url,
    tag: `review-${p.url}`,
  });
}

/** Every minute: finds the open pull requests of the watched authors and notifies the new ones. */
export class ReviewWatchService {
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private again = false;
  private generation = 0;

  init(): void {
    // State of the former reviewer-based search.
    settings.set('reviews.state', undefined);
    this.schedule();
  }

  shutdown(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  config(): ReviewWatchConfig {
    return { ...DEFAULT_CONFIG, ...settings.get<Partial<ReviewWatchConfig>>(CONFIG_KEY, {}) };
  }

  private state(): ReviewWatchState {
    return settings.get<ReviewWatchState>(STATE_KEY, { prs: [] });
  }

  private setState(patch: Partial<ReviewWatchState>): void {
    settings.set(STATE_KEY, { ...this.state(), ...patch });
    bus.publish('reviews', {});
  }

  view() {
    const { lastCheckAt, lastError, me, prs: saved } = this.state();
    // Lists saved before approvals were tracked lack approvedBy until the next poll.
    const prs = saved.map((p) => ({ ...p, approvedBy: p.approvedBy ?? [], previouslyApprovedBy: p.previouslyApprovedBy ?? [] }));
    const ignored = new Set(settings.get<string[]>(IGNORED_KEY, []));
    return { config: this.config(), lastCheckAt, lastError, me, prs: prs.filter((p) => !ignored.has(p.url)), ignored: prs.filter((p) => ignored.has(p.url)) };
  }

  /** Hides pull requests from the list and their notifications, or shows them again. */
  ignore(urls: unknown, ignored: boolean): ReturnType<ReviewWatchService['view']> {
    const list = cleanList(urls, PR_URL, 'pull request URL');
    const rest = settings.get<string[]>(IGNORED_KEY, []).filter((u) => !list.includes(u));
    settings.set(IGNORED_KEY, (ignored ? [...rest, ...list] : rest).slice(-MAX_IGNORED));
    bus.publish('reviews', {});
    return this.view();
  }

  saveConfig(input: Partial<ReviewWatchConfig>): ReturnType<ReviewWatchService['view']> {
    const before = this.config();
    const next = normalizeReviewConfig(input);
    settings.set(CONFIG_KEY, next);
    const filter = (c: ReviewWatchConfig): string => JSON.stringify([c.enabled, c.teams, c.authors, c.repos, c.includeDrafts]);
    if (filter(before) !== filter(next)) {
      this.generation++;
      settings.set(STATE_KEY, { prs: [] } satisfies ReviewWatchState);
      this.schedule();
    }
    bus.publish('reviews', {});
    return this.view();
  }

  private schedule(): void {
    this.shutdown();
    const c = this.config();
    if (c.enabled && c.teams.length) {
      this.timer = setInterval(() => void this.check(), POLL_MS);
      this.timer.unref();
      void this.check();
    }
  }

  /** Polls now; a call during a poll queues one more, so a config change is always picked up. */
  check(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = (async () => {
      do {
        this.again = false;
        await this.poll();
      } while (this.again);
    })().finally(() => (this.current = undefined));
    return this.current;
  }

  private async poll(): Promise<void> {
    const generation = this.generation;
    const c = this.config();
    try {
      const me = (await checkGithub()).user;
      const members = new Map(await Promise.all(c.teams.map(async (t) => [t, await teamLogins(t)] as const)));
      const authors = watchedAuthors(c.authors, members, me);
      const found = new Map<string, ReviewPr>();
      for (const q of searchQueries(c, [...authors.keys()])) {
        for (const p of matchingPrs(await searchPrs(q), authors, c.includeDrafts)) {
          found.set(p.url, p);
        }
      }
      if (generation !== this.generation) {
        return;
      }
      const prs = [...found.values()];
      const notified = this.state().notified;
      this.setState({ lastCheckAt: Date.now(), lastError: undefined, me, prs, notified: prs.map((p) => p.url) });
      if (notified && this.config().notify) {
        const ignored = settings.get<string[]>(IGNORED_KEY, []);
        prs.filter((p) => !notified.includes(p.url) && !ignored.includes(p.url)).forEach(notifyReview);
      }
    } catch (e) {
      if (generation === this.generation) {
        this.setState({ lastCheckAt: Date.now(), lastError: errorMessage(e) });
      }
    }
  }
}

export const reviews = new ReviewWatchService();
