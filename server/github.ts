import { githubApi, githubResponse } from './githubApi.js';
import { githubToken } from './signin/signin.js';

export interface GithubRepo {
  fullName: string;
  name: string;
  owner: string;
  ownerIsOrg: boolean;
  url: string;
  description?: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  defaultBranch: string;
  pushedAt?: string;
}

interface ApiRepo {
  full_name: string;
  name: string;
  owner: { login: string; type: string };
  clone_url: string;
  description: string | null;
  private: boolean;
  archived: boolean;
  fork: boolean;
  default_branch: string;
  pushed_at: string | null;
}

const MAX_PAGES = 50;
const CACHE_MS = 10 * 60_000;
let cache: { token: string; at: number; repos: GithubRepo[] } | undefined;

/** Every repository the signed-in GitHub user can access (own, collaborator, organization member), most recently pushed first. */
export async function listGithubRepos(refresh = false): Promise<GithubRepo[]> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
  }
  if (!refresh && cache?.token === token && Date.now() - cache.at < CACHE_MS) {
    return cache.repos;
  }
  const base = '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member';
  const fetchPage = async (page: number): Promise<{ items: ApiRepo[]; last: number }> => {
    const res = await githubResponse(`${base}&page=${page}`);
    const last = Number(/[?&]page=(\d+)>;\s*rel="last"/.exec(res.headers.get('link') ?? '')?.[1] ?? page);
    return { items: (await res.json()) as ApiRepo[], last };
  };
  const first = await fetchPage(1);
  const rest = await Promise.all(Array.from({ length: Math.min(first.last, MAX_PAGES) - 1 }, (_, i) => fetchPage(i + 2)));
  const repos: GithubRepo[] = [first, ...rest]
    .flatMap((p) => p.items)
    .map((r) => ({
      fullName: r.full_name,
      name: r.name,
      owner: r.owner.login,
      ownerIsOrg: r.owner.type === 'Organization',
      url: r.clone_url,
      description: r.description ?? undefined,
      private: r.private,
      archived: r.archived,
      fork: r.fork,
      defaultBranch: r.default_branch,
      pushedAt: r.pushed_at ?? undefined,
    }));
  cache = { token, at: Date.now(), repos };
  return repos;
}

/** Organizations of the signed-in user: memberships plus the owners of reachable repositories (covers orgs hidden from /user/orgs by SSO). */
export async function listGithubOrgs(refresh = false): Promise<string[]> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
  }
  const [repos, member] = await Promise.all([
    listGithubRepos(refresh),
    githubApi<{ login: string }[]>('/user/orgs?per_page=100')
      .then((orgs) => orgs.map((o) => o.login))
      .catch(() => [] as string[]),
  ]);

  return [...new Set([...member, ...repos.filter((r) => r.ownerIsOrg).map((r) => r.owner)])].sort((a, b) => a.localeCompare(b));
}
