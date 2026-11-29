import { githubToken } from './signin/signin.js';

export interface GithubCall {
  method?: string;
  /** Sent as JSON. */
  body?: unknown;
  /** The raw file content instead of JSON. */
  raw?: boolean;
  /** Named in the error of a failed call, e.g. "on owner/repo". */
  context?: string;
}

const SIGN_IN_FIRST = 'Sign in to GitHub in Settings > Accounts first.';

/** One call of the GitHub REST (or GraphQL) API with the signed-in token; throws a readable error for a non-2xx answer. */
export async function githubResponse(path: string, call: GithubCall = {}): Promise<Response> {
  const token = githubToken();
  if (!token) {
    throw new Error(SIGN_IN_FIRST);
  }
  const res = await fetch(`https://api.github.com${path}`, {
    method: call.method ?? (call.body === undefined ? 'GET' : 'POST'),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: call.raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'orrery',
      ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status}${call.context ? ` ${call.context}` : ''}: ${(await res.text()).slice(0, 300)}`);
  }
  return res;
}

export async function githubApi<T>(path: string, call: GithubCall = {}): Promise<T> {
  const res = await githubResponse(path, call);
  return (call.raw ? await res.text() : await res.json()) as T;
}
