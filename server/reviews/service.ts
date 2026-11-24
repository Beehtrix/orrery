import { bus, notify } from '../events.js';
import { settings } from '../settings.js';
import { checkGithub, githubToken } from '../signin/signin.js';
import { errorMessage } from '../util.js';

export interface ReviewWatchConfig {
  enabled: boolean;
  /** GitHub teams as org/team-slug. */
  teams: string[];
  /** GitHub logins of the authors to watch; empty watches every author. */
  authors: string[];
  includeDrafts: boolean;
  /** Browser notification for each new pull request. */
  notify: boolean;
  /** List them at the bottom of the Sessions panel. */
  panel: boolean;
}

export interface ReviewPr {
  teams: string[];
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  draft: boolean;
}

interface ReviewWatchState {
  lastCheckAt?: number;
  lastError?: string;
  me?: string;
  prs: ReviewPr[];
  /** Pull requests already notified; unset until the first check after a config change, which notifies nothing. */
  notified?: string[];
}

/** An item of GET /search/issues. */
export interface SearchItem {
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  draft?: boolean;
  repository_url: string;
  user?: { login?: string } | null;
}

const CONFIG_KEY = 'reviews';
const STATE_KEY = 'reviews.state';
const DEFAULT_CONFIG: ReviewWatchConfig = { enabled: false, teams: [], authors: [], includeDrafts: false, notify: true, panel: true };
const POLL_MS = 60_000;
const TEAM = /^[\w.-]+\/[\w.-]+$/;
const LOGIN = /^[\w-]+$/;

/** The pull requests of a team search worth a notification: watched authors, not drafts, not your own (you cannot approve them). */
export function matchingPrs(team: string, items: SearchItem[], c: Pick<ReviewWatchConfig, 'authors' | 'includeDrafts'>, me?: string): ReviewPr[] {
  const authors = new Set(c.authors.map((a) => a.toLowerCase()));
  return items
    .map((i) => ({
      teams: [team],
      repo: i.repository_url.replace(/^.*\/repos\//, ''),
      number: i.number,
      title: i.title,
      url: i.html_url,
      author: i.user?.login ?? '',
      createdAt: i.created_at,
      draft: i.draft === true,
    }))
    .filter((p) => (c.includeDrafts || !p.draft) && p.author.toLowerCase() !== me?.toLowerCase() && (authors.size === 0 || authors.has(p.author.toLowerCase())));
}

function cleanList(values: unknown, pattern: RegExp, what: string): string[] {
  const list = (Array.isArray(values) ? values : []).map((v) => String(v).trim().replace(/^@/, '')).filter(Boolean);
  const bad = list.find((v) => !pattern.test(v));
  if (bad) {
    throw new Error(`Invalid ${what}: "${bad}".`);
  }
  return [...new Set(list)];
}

async function ghGet<T>(path: string): Promise<T> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub on the Sign-ins page first.');
  }
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orrery' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

/** Teams of the signed-in user, as org/team-slug. */
export async function myTeams(): Promise<{ id: string; name: string }[]> {
  const teams = await ghGet<{ name: string; slug: string; organization: { login: string } }[]>('/user/teams?per_page=100');
  return teams.map((t) => ({ id: `${t.organization.login}/${t.slug}`, name: t.name })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function teamMembers(teams: string[]): Promise<string[]> {
  const lists = await Promise.all(
    cleanList(teams, TEAM, 'team (org/team-slug)').map((t) => {
      const [org, slug] = t.split('/');
      return ghGet<{ login: string }[]>(`/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/members?per_page=100`);
    }),
  );
  return [...new Set(lists.flat().map((m) => m.login))].sort((a, b) => a.localeCompare(b));
}

function notifyReview(p: ReviewPr): void {
  notify({
    kind: 'review',
    title: `${p.author} needs a review from ${p.teams.map((t) => t.split('/')[1]).join(', ')}`,
    body: `${p.repo} #${p.number}: ${p.title}`,
    link: p.url,
    tag: `review-${p.url}`,
  });
}

/** Every minute: finds the open pull requests waiting for a review of the watched teams and notifies the new ones. */
export class ReviewWatchService {
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private again = false;
  private generation = 0;

  init(): void {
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
    const { lastCheckAt, lastError, me, prs } = this.state();
    return { config: this.config(), lastCheckAt, lastError, me, prs };
  }

  saveConfig(input: Partial<ReviewWatchConfig>): ReturnType<ReviewWatchService['view']> {
    const before = this.config();
    const next: ReviewWatchConfig = {
      enabled: input.enabled === true,
      teams: cleanList(input.teams, TEAM, 'team (org/team-slug)'),
      authors: cleanList(input.authors, LOGIN, 'GitHub login'),
      includeDrafts: input.includeDrafts === true,
      notify: input.notify !== false,
      panel: input.panel !== false,
    };
    settings.set(CONFIG_KEY, next);
    const filter = (c: ReviewWatchConfig): string => JSON.stringify([c.enabled, c.teams, c.authors, c.includeDrafts]);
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
      const found = new Map<string, ReviewPr>();
      for (const team of c.teams) {
        const q = `is:pr is:open archived:false team-review-requested:${team}${c.includeDrafts ? '' : ' draft:false'}`;
        const res = await ghGet<{ items: SearchItem[] }>(`/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=100`);
        for (const p of matchingPrs(team, res.items, c, me)) {
          const known = found.get(p.url);
          if (known) {
            known.teams.push(team);
          } else {
            found.set(p.url, p);
          }
        }
      }
      if (generation !== this.generation) {
        return;
      }
      const prs = [...found.values()];
      const notified = this.state().notified;
      this.setState({ lastCheckAt: Date.now(), lastError: undefined, me, prs, notified: prs.map((p) => p.url) });
      if (notified && this.config().notify) {
        prs.filter((p) => !notified.includes(p.url)).forEach(notifyReview);
      }
    } catch (e) {
      if (generation === this.generation) {
        this.setState({ lastCheckAt: Date.now(), lastError: errorMessage(e) });
      }
    }
  }
}

export const reviews = new ReviewWatchService();
