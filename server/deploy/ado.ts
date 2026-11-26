import { authHeader } from '../trackers/azure-devops/rest.js';
import { githubToken } from '../signin/signin.js';

export interface DeployConfig {
  organization: string;
  project: string;
  repository: string;
  stgPipelineId: number;
  prdPipelineId: number;
  /** Datadog `env` tag of each environment, for the rollout check. */
  datadogEnv: { stg: string; prd: string };
  argocdUrl: { stg: string; prd: string };
  /** Post the announcement to Teams when the release PR is ready. */
  teamsAnnounce: boolean;
}

/** Empty until the user describes their GitOps repository and release pipelines in Settings > Deployments. */
export const DEFAULT_DEPLOY_CONFIG: DeployConfig = {
  organization: '',
  project: '',
  repository: '',
  stgPipelineId: 0,
  prdPipelineId: 0,
  datadogEnv: { stg: 'stg', prd: 'prd' },
  argocdUrl: { stg: '', prd: '' },
  teamsAnnounce: false,
};

export type DeployEnv = 'stg' | 'prd';
/** Branch whose content is copied into the environment, and the environment branch. */
export const BRANCHES: Record<DeployEnv, { source: string; target: string; prBranch: (c: string) => string }> = {
  stg: { source: 'dev', target: 'stg', prBranch: (c) => `${c}-rc-stg` },
  prd: { source: 'stg', target: 'prd', prBranch: (c) => `${c}-release-prd` },
};
// Folders under apps/<component> that are not services.
const NOT_SERVICES = new Set(['cert-manager', 'external-secrets', 'istio', 'secrets', 'configmaps']);

const API = 'api-version=7.1';
const emailCache = new Map<string, string | undefined>();

async function ado<T>(url: string, init: { method?: string; body?: unknown; contentType?: string; text?: boolean } = {}): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { Authorization: await authHeader(), Accept: 'application/json', ...(init.body !== undefined ? { 'Content-Type': init.contentType ?? 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(60_000),
    redirect: 'manual',
  });
  if (!res.ok) {
    throw new Error(`Azure DevOps ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
  return (init.text ? await res.text() : await res.json()) as T;
}

async function github<T>(path: string, raw = false): Promise<T> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
  }
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orrery' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return (raw ? await res.text() : await res.json()) as T;
}

export interface TimelineRecord {
  id: string;
  parentId?: string | null;
  type: string;
  name: string;
  state: 'pending' | 'inProgress' | 'completed';
  result?: string | null;
  order?: number;
}

/** Where a running Azure Pipelines run is: "Stage › Job › Task", or the approval it waits for. */
export function pipelinePosition(records: TimelineRecord[]): string | undefined {
  const running = (type: string, parentIds?: Set<string>): TimelineRecord | undefined =>
    records
      .filter((r) => r.type === type && r.state === 'inProgress' && (!parentIds || (r.parentId && parentIds.has(r.parentId))))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
  const stage = running('Stage');
  // Jobs hang under a phase of the stage.
  const phases = new Set(records.filter((r) => r.type === 'Phase' && stage && r.parentId === stage.id).map((r) => r.id));
  const job = running('Job', stage ? phases : undefined);
  const task = job && running('Task', new Set([job.id]));
  const path = [stage?.name, job?.name, task?.name].filter(Boolean);
  if (path.length) {
    return path.join(' › ');
  }
  const approval = records.find((r) => r.type === 'Checkpoint' && r.state === 'inProgress');
  if (approval) {
    const waitingStage = records.find((r) => r.id === approval.parentId);
    return `waiting for approval${waitingStage ? ` of ${waitingStage.name}` : ''}`;
  }

  return undefined;
}

/** Position of the Azure Pipelines run behind a results link (`.../_build/results?buildId=N`). */
export async function pipelinePositionOf(resultsUrl: string): Promise<string | undefined> {
  const m = /^(https:\/\/dev\.azure\.com\/[^/]+\/[^/]+)\/_build\/results\?buildId=(\d+)/i.exec(resultsUrl);
  if (!m) {
    return undefined;
  }
  const timeline = await ado<{ records: TimelineRecord[] }>(`${m[1]}/_apis/build/builds/${m[2]}/timeline?${API}`);

  return pipelinePosition(timeline.records ?? []);
}

export type ReleaseLink = { kind: 'run'; runId: number } | { kind: 'pr'; prId: number };

const sameName = (a: string, b: string): boolean => decodeURIComponent(a).toLowerCase() === decodeURIComponent(b).toLowerCase();

/**
 * A release pipeline run (`.../_build/results?buildId=N`) or release pull request (`.../_git/<repo>/pullrequest/N`) of the
 * configured release project; dev.azure.com and the older <org>.visualstudio.com hosts are both accepted.
 */
export function parseReleaseLink(input: string, cfg: Pick<DeployConfig, 'organization' | 'project' | 'repository'>): ReleaseLink {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('Paste the link of a release pipeline run or of a release pull request.');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const host = url.hostname.toLowerCase();
  let org: string | undefined;
  if (host === 'dev.azure.com') {
    org = parts.shift();
  } else if (host.endsWith('.visualstudio.com')) {
    org = host.split('.')[0];
  }
  const project = parts.shift();
  if (!org || !project) {
    throw new Error('That is not an Azure DevOps link. Paste the link of a release pipeline run or of a release pull request.');
  }
  if (!sameName(org, cfg.organization) || !sameName(project, cfg.project)) {
    throw new Error(`That link is in ${decodeURIComponent(org)}/${decodeURIComponent(project)}; releases run in ${cfg.organization}/${cfg.project} (Settings > Deployments).`);
  }
  if (parts[0] === '_build') {
    const runId = Number(url.searchParams.get('buildId'));
    if (Number.isInteger(runId) && runId > 0) {
      return { kind: 'run', runId };
    }
  }
  if (parts[0] === '_git' && parts[2]?.toLowerCase() === 'pullrequest') {
    const prId = Number(parts[3]);
    if (!sameName(parts[1], cfg.repository)) {
      throw new Error(`That pull request is in ${decodeURIComponent(parts[1])}; release pull requests are in ${cfg.repository}.`);
    }
    if (Number.isInteger(prId) && prId > 0) {
      return { kind: 'pr', prId };
    }
  }
  throw new Error('Paste the link of a release pipeline run (…/_build/results?buildId=…) or of a release pull request (…/pullrequest/…).');
}

/** Environment and component of a release pull request, from its branches (`<component>-rc-stg` into stg, `<component>-release-prd` into prd). */
export function releaseBranch(source: string, target: string): { env: DeployEnv; component: string } | undefined {
  const strip = (ref: string): string => ref.replace(/^refs\/heads\//, '');
  for (const env of ['stg', 'prd'] as const) {
    const b = BRANCHES[env];
    const suffix = b.prBranch('');
    const from = strip(source);
    if (strip(target) === b.target && from.endsWith(suffix) && from.length > suffix.length) {
      return { env, component: from.slice(0, -suffix.length) };
    }
  }
  return undefined;
}

/** Release number in a release pull request title ("payments-api - RC 1.228.194" -> "1.228.194"). */
export function releaseNumberInTitle(title: string): string | undefined {
  return /\bv?(\d+(?:\.\d+){1,3})\b(?!.*\bv?\d+\.\d+)/.exec(title)?.[1];
}

const versionQuery = (version: string | { commit: string }): string =>
  typeof version === 'string'
    ? `versionDescriptor.version=${encodeURIComponent(version)}`
    : `versionDescriptor.versionType=commit&versionDescriptor.version=${encodeURIComponent(version.commit)}`;

/** The release number as a tag in the style of the environment's tags (`1.2.3` -> `v1.2.3` when they start with v). */
export function releaseTagOf(releaseNumber: string, sourceTag?: string): string {
  if (sourceTag && sameVersion(sourceTag, releaseNumber)) {
    return sourceTag;
  }
  const bare = releaseNumber.replace(/^v/i, '');
  return sourceTag && /^v/i.test(sourceTag) ? `v${bare}` : releaseNumber;
}

/** `v1.228.167` -> [1, 228, 167]; unknown parts sort first. */
export function parseVersion(tag: string): number[] {
  return (/(\d+(?:\.\d+)*)/.exec(tag)?.[1] ?? '').split('.').filter(Boolean).map(Number);
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) {
      return d;
    }
  }
  return 0;
}

export const sameVersion = (a?: string, b?: string): boolean => !!a && !!b && compareVersions(a, b) === 0 && parseVersion(a).length > 0;

/** `a` is `b` or a later release, which includes `b`'s changes. */
export const atLeastVersion = (a?: string, b?: string): boolean => !!a && !!b && parseVersion(a).length > 0 && compareVersions(a, b) >= 0;

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Components whose name matches the repository name, with or without its organization prefix (Acme.Billing.Api -> billing-api). */
export function guessComponents(repo: string, components: string[]): string[] {
  const base = repo.split('/').pop() ?? repo;
  const names = [...new Set([norm(base), norm(base.replace(/^[^.]+\.(?=.)/, ''))])];
  const matches = (c: string, name: string): boolean => norm(c) === name || (name.length > 3 && (norm(c).startsWith(name) || name.startsWith(norm(c))));
  return components.filter((c) => names.some((n) => matches(c, n)));
}

/** Parses the `values:` list of the `component` parameter of the release pipeline. */
export function parseComponentValues(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*-\s*name:\s*component\s*$/.test(l));
  if (start < 0) {
    return [];
  }
  const out: string[] = [];
  let inValues = false;
  for (const line of lines.slice(start + 1)) {
    if (/^\s*-\s*name:/.test(line) || /^\S/.test(line)) {
      break;
    }
    if (/^\s*values:\s*$/.test(line)) {
      inValues = true;
      continue;
    }
    const m = /^\s*-\s*['"]?([\w.-]+)['"]?\s*$/.exec(line);
    if (inValues && m) {
      out.push(m[1]);
    } else if (inValues && /^\s*\w+:/.test(line)) {
      inValues = false;
    }
  }
  return out;
}

/** Build pipeline of one component of a repository that builds several (`.pipelines/<component>-build.yaml`). */
export interface ComponentBuild {
  /** Prefix of its release tags (`server-` for `server-v1.2.3`). */
  tagPrefix: string;
  /** Trigger path filters; empty when it builds on any change. */
  paths: string[];
}

export function parseComponentBuild(yaml: string): ComponentBuild {
  const tagPrefix = /tagFormat:\s*['"]?([^'"\s$]*)\$\{version\}/.exec(yaml)?.[1] ?? '';
  const lines = yaml.split(/\r?\n/);
  const indent = (l: string): number => l.length - l.trimStart().length;
  const paths: string[] = [];
  const trigger = lines.findIndex((l) => /^trigger:\s*$/.test(l));
  let pathsAt = -1;
  let includeAt = -1;
  for (const line of trigger < 0 ? [] : lines.slice(trigger + 1)) {
    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }
    if (indent(line) === 0) {
      break;
    }
    if (/^\s*paths:\s*$/.test(line)) {
      pathsAt = indent(line);
    } else if (pathsAt >= 0 && indent(line) <= pathsAt) {
      pathsAt = includeAt = -1;
    } else if (pathsAt >= 0 && /^\s*include:\s*$/.test(line)) {
      includeAt = indent(line);
    } else if (includeAt >= 0 && indent(line) <= includeAt && !line.trim().startsWith('-')) {
      includeAt = -1;
    } else if (includeAt >= 0) {
      const m = /^\s*-\s*['"]?([^'"]+?)['"]?\s*$/.exec(line);
      if (m) {
        paths.push(m[1]);
      }
    }
  }

  return { tagPrefix, paths };
}

/** Whether a changed file triggers a pipeline with these path filters (`dir/*` and `dir` both cover the folder). */
export function matchesTriggerPaths(file: string, paths: string[]): boolean {
  return (
    !paths.length ||
    paths.some((p) => {
      const pattern = p.replace(/^\/+/, '').replace(/\/?\*$/, '');
      const re = new RegExp(`^${pattern.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}(/|$)`, 'i');

      return re.test(file);
    })
  );
}

export async function githubComponentBuild(repo: string, component: string): Promise<ComponentBuild | undefined> {
  for (const dir of ['.pipelines', '.pipeline']) {
    try {
      return parseComponentBuild(await github<string>(`/repos/${repo}/contents/${dir}/${encodeURIComponent(component)}-build.yaml`, true));
    } catch {
      // Not in this folder.
    }
  }

  return undefined;
}

/** Files a commit changed against its first parent (the whole pull request for a merge commit). */
export async function githubChangedFiles(repo: string, sha: string): Promise<string[]> {
  const commit = await github<{ parents: { sha: string }[]; files?: { filename: string }[] }>(`/repos/${repo}/commits/${sha}`);
  if (commit.parents.length < 2) {
    return (commit.files ?? []).map((f) => f.filename);
  }
  const diff = await github<{ files?: { filename: string }[] }>(`/repos/${repo}/compare/${commit.parents[0].sha}...${sha}`);

  return (diff.files ?? []).map((f) => f.filename);
}

/** Newest tags looked at when a commit has no tag of its own. */
const TAG_SCAN_LIMIT = 40;

/**
 * Release tag that ships a commit (owner/repo), if CI made one yet: the tag on the commit itself, else the oldest tag that
 * contains it (CI tags a later commit of the branch, not always the merge commit). `prefix` picks one tag series.
 */
export async function githubTagForCommit(repo: string, sha: string, prefix = ''): Promise<string | undefined> {
  const tags: { name: string; commit: { sha: string } }[] = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await github<{ name: string; commit: { sha: string } }[]>(`/repos/${repo}/tags?per_page=100&page=${page}`);
    tags.push(...batch.filter((t) => t.name.toLowerCase().startsWith(prefix.toLowerCase())));
    if (batch.length < 100) {
      break;
    }
  }
  const exact = tags.find((t) => t.commit.sha === sha);
  if (exact) {
    return exact.name;
  }
  // Newest first: a tag behind the commit means every older one is too; a diverged tag is on another branch.
  const newest = tags.filter((t) => parseVersion(t.name).length > 0).sort((a, b) => compareVersions(b.name, a.name));
  let found: string | undefined;
  for (const t of newest.slice(0, TAG_SCAN_LIMIT)) {
    const { status } = await github<{ status: 'ahead' | 'identical' | 'behind' | 'diverged' }>(`/repos/${repo}/compare/${sha}...${t.commit.sha}`);
    if (status === 'behind') {
      break;
    }
    if (status === 'ahead' || status === 'identical') {
      found = t.name;
    }
  }

  return found;
}

export interface LinkedPr {
  source: 'ado' | 'github';
  repo: string;
  number: number;
  url: string;
  title: string;
  merged: boolean;
  mergeCommit?: string;
  tag?: string;
}

export class DeployClient {
  private readonly org: string;
  private readonly project: string;

  constructor(private readonly cfg: DeployConfig) {
    this.org = `https://dev.azure.com/${encodeURIComponent(cfg.organization)}`;
    this.project = encodeURIComponent(cfg.project);
  }

  private get repo(): string {
    return encodeURIComponent(this.cfg.repository);
  }

  /** A file of the GitOps repository at a branch, or at a commit when `version` is `{ commit }`. */
  async file(path: string, version: string | { commit: string }): Promise<string | undefined> {
    try {
      return await ado<string>(`${this.org}/${this.project}/_apis/git/repositories/${this.repo}/items?path=${encodeURIComponent(path)}&${versionQuery(version)}&includeContent=true&$format=text&${API}`, {
        text: true,
      });
    } catch {
      return undefined;
    }
  }

  /** Components the release pipeline accepts, from its YAML on the branch it runs from. */
  async components(env: DeployEnv): Promise<string[]> {
    return parseComponentValues((await this.file('/.pipeline/release-pr.yaml', BRANCHES[env].source)) ?? '');
  }

  /** Image tag of every service of a component on a branch (or at a commit) of the GitOps repository. */
  async serviceTags(component: string, version: string | { commit: string }): Promise<{ service: string; tag?: string }[]> {
    let folders: string[] = [];
    try {
      const r = await ado<{ value: { path: string; isFolder?: boolean }[] }>(
        `${this.org}/${this.project}/_apis/git/repositories/${this.repo}/items?scopePath=${encodeURIComponent(`/apps/${component}`)}&recursionLevel=OneLevel&${versionQuery(version)}&${API}`,
      );
      folders = r.value.filter((v) => v.isFolder && v.path !== `/apps/${component}`).map((v) => v.path.split('/').pop()!);
    } catch {
      return [];
    }
    const services = await Promise.all(
      folders
        .filter((f) => !NOT_SERVICES.has(f))
        .map(async (service): Promise<{ service: string; tag?: string } | undefined> => {
          const text = await this.file(`/apps/${component}/${service}/common.yaml`, version);
          return text === undefined ? undefined : { service, tag: /\btag:\s*['"]?([\w.+-]+)['"]?/.exec(text)?.[1] };
        }),
    );
    return services.filter((s) => s !== undefined);
  }

  async componentTags(component: string): Promise<{ services: string[]; dev?: string; stg?: string; prd?: string }> {
    const [dev, stg, prd] = await Promise.all(['dev', 'stg', 'prd'].map((b) => this.serviceTags(component, b)));
    const first = (list: { tag?: string }[]): string | undefined => list.find((s) => s.tag)?.tag;
    return { services: [...new Set([...dev, ...stg, ...prd].filter((s) => s.tag).map((s) => s.service))], dev: first(dev), stg: first(stg), prd: first(prd) };
  }

  /** Pull requests linked to the work item (Azure Repos links) and GitHub PRs that mention AB#<id>. */
  async linkedPrs(workItemId: number, githubOrgs: string[]): Promise<{ title: string; type: string; parentId?: number; childIds: number[]; prs: LinkedPr[] }> {
    const wi = await ado<{ fields: Record<string, unknown>; relations?: { rel: string; url: string; attributes?: { name?: string } }[] }>(
      `${this.org}/_apis/wit/workitems/${workItemId}?$expand=relations&${API}`,
    );
    const prs: LinkedPr[] = [];
    for (const r of wi.relations ?? []) {
      const m = /^vstfs:\/\/\/Git\/PullRequestId\/([^%]+)%2[Ff]([^%]+)%2[Ff](\d+)$/.exec(r.url);
      if (r.rel === 'ArtifactLink' && m) {
        try {
          const pr = await ado<{ title: string; status: string; repository: { name: string; webUrl: string; id: string }; lastMergeCommit?: { commitId: string } }>(
            `${this.org}/${m[1]}/_apis/git/repositories/${m[2]}/pullrequests/${m[3]}?${API}`,
          );
          const merged = pr.status === 'completed';
          const commit = merged ? pr.lastMergeCommit?.commitId : undefined;
          prs.push({
            source: 'ado',
            repo: pr.repository.name,
            number: Number(m[3]),
            url: `${pr.repository.webUrl}/pullrequest/${m[3]}`,
            title: pr.title,
            merged,
            mergeCommit: commit,
            tag: commit ? await this.adoTagFor(m[1], pr.repository.id, commit) : undefined,
          });
        } catch {
          // A PR in a project we cannot read is skipped.
        }
      }
    }
    try {
      const orgs = githubOrgs.map((o) => `org:${o}`).join(' ');
      const found = await github<{ items: { number: number; html_url: string; title: string; body: string | null; repository_url: string }[] }>(
        `/search/issues?q=${encodeURIComponent(`"#${workItemId}" type:pr ${orgs}`)}&per_page=20`,
      );
      // Search tokenizes AB#123; keep only exact mentions.
      const mention = new RegExp(`#${workItemId}\\b`, 'i');
      for (const item of found.items.filter((i) => mention.test(`${i.title}\n${i.body ?? ''}`))) {
        const repo = item.repository_url.replace('https://api.github.com/repos/', '');
        const pr = await github<{ merged: boolean; merge_commit_sha: string | null }>(`/repos/${repo}/pulls/${item.number}`);
        prs.push({
          source: 'github',
          repo,
          number: item.number,
          url: item.html_url,
          title: item.title,
          merged: pr.merged,
          mergeCommit: pr.merged ? (pr.merge_commit_sha ?? undefined) : undefined,
          tag: pr.merged && pr.merge_commit_sha ? await this.githubTagFor(repo, pr.merge_commit_sha) : undefined,
        });
      }
    } catch {
      // GitHub search is best effort (no sign-in, rate limit).
    }
    const parent = Number(wi.fields['System.Parent']);
    const childIds = (wi.relations ?? [])
      .filter((r) => r.rel === 'System.LinkTypes.Hierarchy-Forward')
      .map((r) => Number(/\/(\d+)$/.exec(r.url)?.[1]))
      .filter((n) => n > 0);
    return { title: String(wi.fields['System.Title'] ?? ''), type: String(wi.fields['System.WorkItemType'] ?? ''), parentId: parent > 0 ? parent : undefined, childIds, prs };
  }

  /** Title, type and state of work items (at most 200 per call). */
  async workItems(ids: number[]): Promise<{ id: number; title: string; type: string; state: string }[]> {
    if (!ids.length) {
      return [];
    }
    const r = await ado<{ value: { id: number; fields: Record<string, unknown> }[] }>(
      `${this.org}/_apis/wit/workitems?ids=${ids.slice(0, 200).join(',')}&fields=System.Title,System.WorkItemType,System.State&${API}`,
    );
    return r.value.map((w) => ({ id: w.id, title: String(w.fields['System.Title'] ?? ''), type: String(w.fields['System.WorkItemType'] ?? ''), state: String(w.fields['System.State'] ?? '') }));
  }

  private async adoTagFor(project: string, repoId: string, commit: string): Promise<string | undefined> {
    const r = await ado<{ value: { name: string; objectId: string; peeledObjectId?: string }[] }>(`${this.org}/${project}/_apis/git/repositories/${repoId}/refs?filter=tags/&peelTags=true&${API}`);
    return r.value.find((t) => (t.peeledObjectId ?? t.objectId) === commit)?.name.replace('refs/tags/', '');
  }

  private async githubTagFor(repo: string, sha: string): Promise<string | undefined> {
    return githubTagForCommit(repo, sha);
  }

  async queueRelease(env: DeployEnv, component: string, releaseNumber: string): Promise<{ id: number; url: string }> {
    const pipelineId = env === 'stg' ? this.cfg.stgPipelineId : this.cfg.prdPipelineId;
    const r = await ado<{ id: number; _links?: { web?: { href?: string } } }>(`${this.org}/${this.project}/_apis/pipelines/${pipelineId}/runs?${API}`, {
      method: 'POST',
      body: { resources: { repositories: { self: { refName: `refs/heads/${BRANCHES[env].source}` } } }, templateParameters: { component, releaseNumber } },
    });
    return { id: r.id, url: r._links?.web?.href ?? `${this.org}/${this.project}/_build/results?buildId=${r.id}` };
  }

  async run(env: DeployEnv, runId: number): Promise<{ state: string; result?: string }> {
    const pipelineId = env === 'stg' ? this.cfg.stgPipelineId : this.cfg.prdPipelineId;
    return ado(`${this.org}/${this.project}/_apis/pipelines/${pipelineId}/runs/${runId}?${API}`);
  }

  /** A pipeline run by id: which pipeline it belongs to, its state and the parameters it was queued with. */
  async build(runId: number): Promise<{ pipelineId: number; state: string; result?: string; createdAt?: string; url: string; parameters: Record<string, string> }> {
    const b = await ado<{ definition?: { id: number }; status: string; result?: string; queueTime?: string; templateParameters?: Record<string, string>; _links?: { web?: { href?: string } } }>(
      `${this.org}/${this.project}/_apis/build/builds/${runId}?${API}`,
    );
    const pipelineId = b.definition?.id ?? 0;
    let parameters = b.templateParameters ?? {};
    if (!parameters.component && pipelineId) {
      // Older runs only expose their parameters through the pipelines API.
      const r = await ado<{ templateParameters?: Record<string, string> }>(`${this.org}/${this.project}/_apis/pipelines/${pipelineId}/runs/${runId}?${API}`).catch(() => undefined);
      parameters = r?.templateParameters ?? parameters;
    }
    return {
      pipelineId,
      state: b.status === 'completed' ? 'completed' : 'inProgress',
      result: b.result,
      createdAt: b.queueTime,
      url: b._links?.web?.href ?? `${this.org}/${this.project}/_build/results?buildId=${runId}`,
      parameters,
    };
  }

  async findPr(env: DeployEnv, component: string): Promise<PrInfo | undefined> {
    const b = BRANCHES[env];
    const r = await ado<{ value: RawPr[] }>(
      `${this.org}/${this.project}/_apis/git/repositories/${this.repo}/pullrequests?searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${b.prBranch(component)}`)}&searchCriteria.targetRefName=${encodeURIComponent(`refs/heads/${b.target}`)}&searchCriteria.status=all&$top=5&${API}`,
    );
    const pr = r.value.find((p) => p.status === 'active') ?? r.value[0];
    return pr ? this.withContributors(this.toPr(pr), pr.description) : undefined;
  }

  async pr(id: number): Promise<PrInfo> {
    const raw = await ado<RawPr>(`${this.org}/${this.project}/_apis/git/repositories/${this.repo}/pullrequests/${id}?${API}`);
    return this.withContributors(this.toPr(raw), raw.description);
  }

  /** Contributors come from the changelog job: in the description, or its comment when the description is truncated. */
  private async withContributors(pr: PrInfo, description?: string): Promise<PrInfo> {
    let listed = parseContributors(description ?? '');
    if (!listed.length) {
      const threads = await ado<{ value: { comments: { content?: string; commentType?: string }[] }[] }>(
        `${this.org}/${this.project}/_apis/git/repositories/${this.repo}/pullrequests/${pr.id}/threads?${API}`,
      );
      const texts = threads.value.flatMap((t) => t.comments.filter((c) => c.commentType !== 'system').map((c) => c.content ?? ''));
      listed = parseContributors(texts.filter((t) => CONTRIBUTORS_HEADING.test(t)).pop() ?? '');
    }
    return { ...pr, contributors: matchContributors(listed, pr.reviewers) };
  }

  private toPr(p: RawPr): PrInfo {
    return {
      id: p.pullRequestId,
      title: p.title,
      status: p.status,
      url: `${this.org}/${this.project}/_git/${this.repo}/pullrequest/${p.pullRequestId}`,
      createdAt: p.creationDate,
      closedAt: p.closedDate,
      sourceBranch: p.sourceRefName?.replace(/^refs\/heads\//, ''),
      targetBranch: p.targetRefName?.replace(/^refs\/heads\//, ''),
      mergeSourceCommit: p.lastMergeSourceCommit?.commitId,
      reviewers: (p.reviewers ?? [])
        .filter((r) => !r.isContainer)
        .map((r) => ({ name: r.displayName, email: r.uniqueName, vote: r.vote, required: !!r.isRequired })),
      contributors: [],
    };
  }

  /** E-mail (UPN) of an Azure DevOps user by display name, for Teams mentions. */
  async emailOf(name: string): Promise<string | undefined> {
    const key = `${this.cfg.organization}|${name.toLowerCase()}`;
    if (emailCache.has(key)) {
      return emailCache.get(key);
    }
    try {
      const r = await ado<{ value: { providerDisplayName?: string; isActive?: boolean; properties?: Record<string, { $value?: string }> }[] }>(
        `https://vssps.dev.azure.com/${encodeURIComponent(this.cfg.organization)}/_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(name)}&queryMembership=None&${API}`,
      );
      const hit = r.value.find((v) => v.isActive !== false && v.providerDisplayName?.toLowerCase() === name.toLowerCase());
      const email = hit?.properties?.Mail?.$value || hit?.properties?.Account?.$value || undefined;
      emailCache.set(key, email);
      return email;
    } catch {
      return undefined;
    }
  }

  async completePr(id: number, sourceCommit: string, bypassReason?: string): Promise<void> {
    await ado(`${this.org}/${this.project}/_apis/git/repositories/${this.repo}/pullrequests/${id}?${API}`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        lastMergeSourceCommit: { commitId: sourceCommit },
        completionOptions: { deleteSourceBranch: true, mergeStrategy: 'noFastForward', ...(bypassReason ? { bypassPolicy: true, bypassReason } : {}) },
      },
    });
  }
}

interface RawPr {
  pullRequestId: number;
  title: string;
  status: string;
  description?: string;
  creationDate?: string;
  closedDate?: string;
  sourceRefName?: string;
  targetRefName?: string;
  lastMergeSourceCommit?: { commitId: string };
  reviewers?: { displayName: string; uniqueName: string; vote: number; isContainer?: boolean; isRequired?: boolean }[];
}

export interface PrInfo {
  id: number;
  title: string;
  status: string;
  url: string;
  createdAt?: string;
  closedAt?: string;
  /** Branches without refs/heads/. */
  sourceBranch?: string;
  targetBranch?: string;
  mergeSourceCommit?: string;
  /** vote: 10 approved, 5 approved with suggestions, 0 none, -5 waiting, -10 rejected. */
  reviewers: { name: string; email: string; vote: number; required: boolean }[];
  /** People whose commits are in the release; each must approve. */
  contributors: Contributor[];
}

export interface Contributor {
  name: string;
  approved: boolean;
  /** Vote of the matching reviewer, when the contributor is one. */
  vote?: number;
}

const CONTRIBUTORS_HEADING = /^#{1,6}\s*Contributors\b/im;

/** Reads the `## Contributors` checklist (`- [ ] Name` / `- [x] Name`). */
export function parseContributors(text: string): { name: string; checked: boolean }[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => CONTRIBUTORS_HEADING.test(l));
  if (start < 0) {
    return [];
  }
  const out: { name: string; checked: boolean }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#/.test(line)) {
      break;
    }
    const m = /^\s*[-*]\s*\[([ xX])\]\s*(.+?)\s*$/.exec(line);
    if (m && !out.some((c) => c.name === m[2])) {
      out.push({ name: m[2], checked: m[1] !== ' ' });
    }
  }
  return out;
}

const person = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');

export function matchContributors(listed: { name: string; checked: boolean }[], reviewers: PrInfo['reviewers']): Contributor[] {
  return listed.map((c) => {
    const vote = reviewers.find((r) => person(r.name) === person(c.name))?.vote;
    return { name: c.name, vote, approved: c.checked || (vote ?? 0) >= 5 };
  });
}

/** Every contributor approved (or every reviewer when no contributor list exists), and nobody rejected. */
export const isApproved = (pr: PrInfo): boolean =>
  !pr.reviewers.some((r) => r.vote < 0) &&
  (pr.contributors.length ? pr.contributors.every((c) => c.approved) : pr.reviewers.length > 0 && pr.reviewers.every((r) => r.vote >= 5));
