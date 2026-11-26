import { githubToken } from '../signin/signin.js';
import type { StepProgress, StepProgressItem } from './types.js';

/** Signature every auto-pilot reply ends with; a thread whose last comment has it is waiting for the reviewer. */
export const AUTOPILOT_SIGNATURE = '--\n🤖 Copilot';
/** Opens an auto-pilot reply that leaves the decision to the reviewer; its thread stays open. */
export const AUTOPILOT_NEEDS_DECISION = 'Needs your decision:';

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

export interface ReviewComment {
  id: number;
  author: string;
  body: string;
  path?: string;
  line?: number;
  url: string;
}

export interface ReviewThread {
  id: string;
  resolved: boolean;
  outdated: boolean;
  path?: string;
  line?: number;
  comments: ReviewComment[];
}

export interface PrState {
  /** GraphQL node id. */
  id: string;
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  draft: boolean;
  inMergeQueue: boolean;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  mergeCommit?: string;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null when the branch needs no review. */
  reviewDecision: string | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  /** SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or null when there are no checks. */
  checks: string | null;
  /** Each check of the head commit. */
  checkRuns: CheckInfo[];
  /** Merge queue entry, while the pull request is queued. */
  queue?: { position: number; state: string; etaSec?: number; checks: CheckInfo[] };
  threads: ReviewThread[];
  /** Conversation comments and review summaries, oldest first. */
  comments: PrComment[];
  /** Logins of the reviewers asked to review who have not reviewed yet. */
  pendingReviewers: string[];
}

export interface PrComment {
  /** `comment:<id>` or `review:<id>`. */
  key: string;
  author: string;
  bot: boolean;
  body: string;
  url: string;
  at: string;
}

export type CheckState = 'running' | 'queued' | 'success' | 'failure' | 'neutral';

export interface CheckInfo {
  name: string;
  state: CheckState;
  url?: string;
  /** GitHub Actions job id, to read the step it is on. */
  actionsJobId?: number;
}

export function parsePrUrl(url: string): PrRef | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(url.trim());
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}

async function gh<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
  }
  const res = await fetch(`https://api.github.com${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'orrery',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

const CONTEXTS = `contexts(first:60){nodes{__typename
  ... on CheckRun{databaseId name status conclusion detailsUrl checkSuite{app{slug} workflowRun{workflow{name}}}}
  ... on StatusContext{context state targetUrl}}}`;

const QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  id url title state isDraft isInMergeQueue headRefName headRefOid baseRefName reviewDecision mergeable mergeCommit{oid}
  commits(last:1){nodes{commit{statusCheckRollup{state ${CONTEXTS}}}}}
  mergeQueueEntry{position state estimatedTimeToMerge headCommit{statusCheckRollup{${CONTEXTS}}}}
  reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:50){nodes{databaseId body url author{login}}}}}
  comments(last:50){nodes{databaseId body url createdAt author{__typename login}}}
  reviews(last:50){nodes{databaseId body url submittedAt author{__typename login}}}
  reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login}}}}
}}}`;

export type GqlContext =
  | {
      __typename: 'CheckRun';
      databaseId: number;
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
      checkSuite: { app: { slug: string } | null; workflowRun: { workflow: { name: string } } | null } | null;
    }
  | { __typename: 'StatusContext'; context: string; state: string; targetUrl: string | null };

interface GqlRollup {
  state?: string;
  contexts: { nodes: GqlContext[] };
}

const FAILED = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'];

export function checkInfo(c: GqlContext): CheckInfo {
  if (c.__typename === 'StatusContext') {
    const state: CheckState = c.state === 'SUCCESS' ? 'success' : FAILED.includes(c.state) ? 'failure' : c.state === 'EXPECTED' ? 'queued' : 'running';

    return { name: c.context, state, url: c.targetUrl ?? undefined };
  }
  const workflow = c.checkSuite?.workflowRun?.workflow.name;
  const state: CheckState =
    c.status === 'IN_PROGRESS'
      ? 'running'
      : c.status !== 'COMPLETED'
        ? 'queued'
        : c.conclusion === 'SUCCESS'
          ? 'success'
          : FAILED.includes(c.conclusion ?? '')
            ? 'failure'
            : 'neutral';

  return {
    name: workflow && workflow !== c.name ? `${workflow} / ${c.name}` : c.name,
    state,
    url: c.detailsUrl ?? undefined,
    actionsJobId: c.checkSuite?.app?.slug === 'github-actions' ? c.databaseId : undefined,
  };
}

/**
 * The latest run of each check: a check re-run (e.g. after the title is edited) leaves its old runs in the rollup,
 * and GitHub's rollup state stays FAILURE while the new run passed.
 */
export function latestChecks(contexts: GqlContext[]): CheckInfo[] {
  const latest = new Map<string, { id: number; info: CheckInfo }>();
  for (const c of contexts) {
    const info = checkInfo(c);
    const id = c.__typename === 'CheckRun' ? c.databaseId : 0;
    const seen = latest.get(info.name);
    if (!seen || id > seen.id) {
      latest.set(info.name, { id, info });
    }
  }

  return [...latest.values()].map((x) => x.info);
}

/** Rollup state of the given checks, as GitHub names it: null without checks. */
export function checksState(checks: CheckInfo[]): string | null {
  if (!checks.length) {
    return null;
  }
  if (checks.some((c) => c.state === 'failure')) {
    return 'FAILURE';
  }

  return checks.some((c) => c.state === 'running' || c.state === 'queued') ? 'PENDING' : 'SUCCESS';
}

/** Step a running GitHub Actions job is on. */
export async function actionsJobStep(ref: PrRef, jobId: number): Promise<string | undefined> {
  const job = await gh<{ steps?: { name: string; status: string }[] }>(`/repos/${ref.owner}/${ref.repo}/actions/jobs/${jobId}`);

  return job.steps?.find((s) => s.status === 'in_progress')?.name;
}

const CHECK_ORDER: Record<CheckState, number> = { failure: 0, running: 1, queued: 2, neutral: 3, success: 4 };
/** Running checks looked into (job step, pipeline stage) per refresh. */
const MAX_LOOKUPS = 3;

/**
 * What the pull request waits on: its checks, or its place in the merge queue and the queue's checks.
 * `locate` tells where a running check is (step, stage); it is best effort.
 */
export async function prProgress(pr: PrState, locate?: (c: CheckInfo) => Promise<string | undefined>): Promise<StepProgress> {
  const list = pr.queue ? pr.queue.checks : pr.checkRuns;
  const open = list.filter((c) => c.state !== 'success' && c.state !== 'neutral').sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state]);
  let lookups = 0;
  const items: StepProgressItem[] = await Promise.all(
    open.map(async (c) => {
      let detail: string | undefined;
      if (locate && c.state === 'running' && lookups++ < MAX_LOOKUPS) {
        detail = await locate(c).catch(() => undefined);
      }

      return { label: c.name, state: c.state, detail, url: c.url };
    }),
  );
  const finished = list.filter((c) => c.state === 'success' || c.state === 'neutral' || c.state === 'failure').length;
  const failed = list.filter((c) => c.state === 'failure').length;
  const checks = list.length ? `checks ${finished}/${list.length} done${failed ? `, ${failed} failed` : ''}` : '';
  if (pr.queue) {
    const eta = pr.queue.etaSec ? `, about ${Math.max(1, Math.round(pr.queue.etaSec / 60))} min to merge` : '';

    return {
      summary: `Merge queue position ${pr.queue.position} (${pr.queue.state.toLowerCase().replace(/_/g, ' ')})${eta}${checks ? `; queue ${checks}` : ''}`,
      items,
      at: Date.now(),
    };
  }

  return { summary: checks ? `${checks[0].toUpperCase()}${checks.slice(1)}` : undefined, items, at: Date.now() };
}

interface GqlPr {
  id: string;
  url: string;
  title: string;
  state: PrState['state'];
  isDraft: boolean;
  isInMergeQueue: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  reviewDecision: string | null;
  mergeable: PrState['mergeable'];
  mergeCommit: { oid: string } | null;
  commits: { nodes: { commit: { statusCheckRollup: GqlRollup | null } }[] };
  mergeQueueEntry: { position: number; state: string; estimatedTimeToMerge: number | null; headCommit: { statusCheckRollup: GqlRollup | null } | null } | null;
  reviewThreads: {
    nodes: { id: string; isResolved: boolean; isOutdated: boolean; path: string | null; line: number | null; comments: { nodes: { databaseId: number; body: string; url: string; author: { login: string } | null }[] } }[];
  };
  comments?: { nodes: { databaseId: number; body: string; url: string; createdAt: string; author: GqlAuthor | null }[] };
  reviews?: { nodes: { databaseId: number; body: string; url: string; submittedAt: string | null; author: GqlAuthor | null }[] };
  reviewRequests?: { nodes: { requestedReviewer: { __typename: string; login?: string } | null }[] };
}

interface GqlAuthor {
  __typename: string;
  login: string;
}

const isBot = (a: GqlAuthor | null): boolean => !a || a.__typename === 'Bot' || a.login.endsWith('[bot]');

export async function prState(ref: PrRef): Promise<PrState> {
  const r = await gh<{ data?: { repository?: { pullRequest?: GqlPr } }; errors?: { message: string }[] }>('/graphql', {
    method: 'POST',
    body: { query: QUERY, variables: { owner: ref.owner, repo: ref.repo, number: ref.number } },
  });
  const p = r.data?.repository?.pullRequest;
  if (!p) {
    throw new Error(`Pull request not readable: ${r.errors?.map((e) => e.message).join('; ') ?? 'not found'}`);
  }
  const checkRuns = latestChecks(p.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []);
  return {
    id: p.id,
    url: p.url,
    title: p.title,
    state: p.state,
    draft: p.isDraft,
    inMergeQueue: p.isInMergeQueue,
    headBranch: p.headRefName,
    headSha: p.headRefOid,
    baseBranch: p.baseRefName,
    mergeCommit: p.mergeCommit?.oid,
    reviewDecision: p.reviewDecision,
    mergeable: p.mergeable,
    checks: checksState(checkRuns),
    checkRuns,
    queue: p.mergeQueueEntry
      ? {
          position: p.mergeQueueEntry.position,
          state: p.mergeQueueEntry.state,
          etaSec: p.mergeQueueEntry.estimatedTimeToMerge ?? undefined,
          checks: latestChecks(p.mergeQueueEntry.headCommit?.statusCheckRollup?.contexts.nodes ?? []),
        }
      : undefined,
    threads: p.reviewThreads.nodes.map((t) => ({
      id: t.id,
      resolved: t.isResolved,
      outdated: t.isOutdated,
      path: t.path ?? undefined,
      line: t.line ?? undefined,
      comments: t.comments.nodes.map((c) => ({ id: c.databaseId, author: c.author?.login ?? 'ghost', body: c.body, path: t.path ?? undefined, line: t.line ?? undefined, url: c.url })),
    })),
    comments: [
      ...(p.comments?.nodes ?? []).map((c) => ({ key: `comment:${c.databaseId}`, author: c.author?.login ?? 'ghost', bot: isBot(c.author), body: c.body, url: c.url, at: c.createdAt })),
      ...(p.reviews?.nodes ?? [])
        .filter((r) => r.body.trim() && r.submittedAt)
        .map((r) => ({ key: `review:${r.databaseId}`, author: r.author?.login ?? 'ghost', bot: isBot(r.author), body: r.body, url: r.url, at: r.submittedAt! })),
    ].sort((a, b) => a.at.localeCompare(b.at)),
    pendingReviewers: (p.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer?.login).filter((l): l is string => !!l),
  };
}

export type PrLabel = 'merged' | 'closed' | 'enqueued' | 'draft' | 'conflicts' | 'open';

const labelCache = new Map<string, { at: number; label: PrLabel }>();
const LABEL_TTL_MS = 60_000;

/** One-word state of GitHub pull requests by URL, in one batched query; unreadable ones are left out. */
export async function prLabels(urls: string[]): Promise<Record<string, PrLabel>> {
  const out: Record<string, PrLabel> = {};
  const todo: { url: string; ref: PrRef }[] = [];
  for (const url of new Set(urls)) {
    const cached = labelCache.get(url);
    // Merged and closed do not change back.
    if (cached && (cached.label === 'merged' || cached.label === 'closed' || Date.now() - cached.at < LABEL_TTL_MS)) {
      out[url] = cached.label;
      continue;
    }
    const ref = parsePrUrl(url);
    if (ref) {
      todo.push({ url, ref });
    }
  }
  if (!todo.length) {
    return out;
  }
  const fields = todo
    .map((t, i) => `p${i}: repository(owner:${JSON.stringify(t.ref.owner)},name:${JSON.stringify(t.ref.repo)}){pullRequest(number:${t.ref.number}){state isDraft isInMergeQueue mergeable}}`)
    .join('\n');
  type Node = { pullRequest: { state: PrState['state']; isDraft: boolean; isInMergeQueue: boolean; mergeable: PrState['mergeable'] } | null } | null;
  const r = await gh<{ data?: Record<string, Node> }>('/graphql', { method: 'POST', body: { query: `query{${fields}}` } });
  todo.forEach((t, i) => {
    const p = r.data?.[`p${i}`]?.pullRequest;
    if (!p) {
      return;
    }
    const label: PrLabel =
      p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : p.isInMergeQueue ? 'enqueued' : p.isDraft ? 'draft' : p.mergeable === 'CONFLICTING' ? 'conflicts' : 'open';
    labelCache.set(t.url, { at: Date.now(), label });
    out[t.url] = label;
  });
  return out;
}

/** Unresolved threads whose last word is the reviewer's (not an auto-pilot reply). */
export function threadsToFix(pr: PrState): ReviewThread[] {
  return pr.threads.filter((t) => !t.resolved && t.comments.length > 0 && !isAutopilotReply(t.comments[t.comments.length - 1].body));
}

const isAutopilotReply = (body: string): boolean => body.replace(/\r\n/g, '\n').trimEnd().endsWith(AUTOPILOT_SIGNATURE);

/** Conversation comments and review summaries of people (not bots) posted after the last auto-pilot reply, which nobody answered yet. */
export function commentsToAddress(pr: PrState): PrComment[] {
  const lastReply = pr.comments.reduce((at, c) => (isAutopilotReply(c.body) && c.at > at ? c.at : at), '');

  return pr.comments.filter((c) => !c.bot && c.at > lastReply && c.body.trim() && !isAutopilotReply(c.body));
}

/** A Copilot code review was requested and has not been posted yet. */
export const copilotReviewPending = (pr: PrState): boolean => pr.pendingReviewers.some((l) => /copilot/i.test(l));

/** Unresolved threads the auto-pilot was given and fixed: its reply is the last comment and does not ask the reviewer to decide. */
export function threadsToResolve(pr: PrState, handled: ReadonlySet<string>): ReviewThread[] {
  return pr.threads.filter((t) => {
    const last = t.comments[t.comments.length - 1];

    return !t.resolved && handled.has(t.id) && last !== undefined && isAutopilotReply(last.body) && !last.body.trimStart().startsWith(AUTOPILOT_NEEDS_DECISION);
  });
}

export async function resolveThread(threadId: string): Promise<void> {
  const r = await gh<{ errors?: { message: string }[] }>('/graphql', {
    method: 'POST',
    body: { query: 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', variables: { id: threadId } },
  });
  if (r.errors?.length) {
    throw new Error(`Could not resolve the review thread: ${r.errors.map((e) => e.message).join('; ')}`);
  }
}

/** The agreed auto-merge rule: open, not draft, approved (or no review required), checks green, mergeable, no unresolved thread. */
export function mergeBlockers(pr: PrState): string[] {
  const out: string[] = [];
  if (pr.state !== 'OPEN') {
    out.push(`the pull request is ${pr.state.toLowerCase()}`);
  }
  if (pr.draft) {
    out.push('it is a draft');
  }
  if (pr.reviewDecision && pr.reviewDecision !== 'APPROVED') {
    out.push(pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes are requested' : 'required approvals are missing');
  }
  if (copilotReviewPending(pr)) {
    out.push('the Copilot review is not posted yet');
  }
  if (pr.checks && pr.checks !== 'SUCCESS') {
    out.push(`checks are ${pr.checks.toLowerCase()}`);
  }
  if (pr.mergeable !== 'MERGEABLE') {
    out.push(pr.mergeable === 'CONFLICTING' ? 'it has conflicts' : 'mergeability is not known yet');
  }
  const open = pr.threads.filter((t) => !t.resolved).length;
  if (open) {
    out.push(`${open} review thread(s) are unresolved`);
  }
  return out;
}

/**
 * Merges with the repository's preferred method (squash, then merge, then rebase), only at the head that was checked.
 * When the repository requires its merge queue, the pull request is added to the queue instead and GitHub merges it later.
 */
export async function mergePr(pr: Pick<PrState, 'id' | 'url' | 'headSha'>): Promise<{ sha: string } | { queued: true }> {
  const ref = parsePrUrl(pr.url);
  if (!ref) {
    throw new Error(`Not a GitHub pull request: ${pr.url}`);
  }
  const headSha = pr.headSha;
  // GitHub only reports the allowed methods to admins; a method it refuses answers 405 "... merges are not allowed".
  const repo = await gh<{ allow_squash_merge?: boolean; allow_merge_commit?: boolean; allow_rebase_merge?: boolean }>(`/repos/${ref.owner}/${ref.repo}`);
  const methods = (
    [
      ['squash', repo.allow_squash_merge],
      ['merge', repo.allow_merge_commit],
      ['rebase', repo.allow_rebase_merge],
    ] as const
  )
    .filter(([, allowed]) => allowed !== false)
    .map(([m]) => m);
  let refused = '';
  for (const method of methods) {
    try {
      const r = await gh<{ sha: string; merged: boolean; message: string }>(`/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/merge`, {
        method: 'PUT',
        body: { merge_method: method, sha: headSha },
      });
      if (!r.merged) {
        throw new Error(r.message);
      }

      return { sha: r.sha };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/^GitHub 405\b.*merge queue/is.test(message)) {
        await enqueuePr(pr.id, headSha);

        return { queued: true };
      }
      if (!/^GitHub 405\b.*merges are not allowed/i.test(message)) {
        throw e;
      }
      refused = message;
    }
  }

  throw new Error(refused || 'No merge method is allowed on this repository.');
}

async function enqueuePr(pullRequestId: string, expectedHeadOid: string): Promise<void> {
  const r = await gh<{ errors?: { message: string }[] }>('/graphql', {
    method: 'POST',
    body: {
      query: 'mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{id}}}',
      variables: { id: pullRequestId, oid: expectedHeadOid },
    },
  });
  if (r.errors?.length) {
    throw new Error(`Could not add the pull request to the merge queue: ${r.errors.map((e) => e.message).join('; ')}`);
  }
}
