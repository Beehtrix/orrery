import { all, one, run as dbRun } from '../db.js';
import { bus, type NotificationKind, notify } from '../events.js';
import { upstream } from '../mcp/upstream.js';
import { monitoring, parseTsv } from '../monitoring/service.js';
import { secrets, settings, type TrackerArea } from '../settings.js';
import { errorMessage, execText, newId } from '../util.js';
import {
  BRANCHES,
  DEFAULT_DEPLOY_CONFIG,
  type DeployConfig,
  type DeployEnv,
  DeployClient,
  type LinkedPr,
  type PrInfo,
  atLeastVersion,
  compareVersions,
  githubChangedFiles,
  githubComponentBuild,
  guessComponents,
  isApproved,
  matchesTriggerPaths,
  parseReleaseLink,
  pipelinePositionOf,
  releaseBranch,
  releaseNumberInTitle,
  releaseTagOf,
  sameVersion,
} from './ado.js';

export type DeployStatus = 'queued' | 'awaiting-approval' | 'ready-to-merge' | 'merged' | 'deployed' | 'failed' | 'cancelled';
const ACTIVE: DeployStatus[] = ['queued', 'awaiting-approval', 'ready-to-merge', 'merged'];
/** How long after the merge the rollout is checked before giving up. */
const VERIFY_WINDOW_MS = 60 * 60_000;
const POLL_MS = 30_000;
/** After the GitOps repository has the tag, Argo CD needs a few minutes before the git tag alone counts as rolled out. */
export const ROLLOUT_GRACE_MS = 5 * 60_000;
/** How often an unmerged release looks whether the environment already runs its tag (or a later one). */
const SUPERSEDED_CHECK_MS = 5 * 60_000;

export interface DeployEvent {
  at: number;
  text: string;
  level?: 'info' | 'warn' | 'error';
}

export interface Rollout {
  method: 'argocd' | 'datadog' | 'none';
  checkedAt: number;
  ok: boolean;
  detail: string;
  versions?: { service: string; version: string }[];
}

export interface Deployment {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: DeployStatus;
  env: DeployEnv;
  component: string;
  services: string[];
  workItemId?: number;
  workItemTitle?: string;
  /** Tag of the task's merged PR, when known. */
  taskTag?: string;
  /** Tag copied into the environment (dev tag for staging, staging tag for production). */
  releaseTag: string;
  previousTag?: string;
  runId?: number;
  runUrl?: string;
  pr?: PrInfo;
  approved: boolean;
  notifiedApproval?: boolean;
  mergedAt?: number;
  bypassed?: boolean;
  rollout?: Rollout;
  /** When the release PR was first found by this deployment. */
  prFoundAt?: number;
  /** Production only: the area's sign-off members (PO/FA) when the deployment started. */
  signOff?: Person[];
  /** Started outside Orrery and tracked from a link: never announced automatically, its starter may have done it. */
  watched?: { from: 'run' | 'pr'; url: string; startedAt: number };
  announcement?: Announcement;
  error?: string;
  events: DeployEvent[];
}

export interface Person {
  name: string;
  email?: string;
}

export interface Announcement {
  /** pending: sends at sendAt unless edited (held), sent, or skipped. */
  status: 'pending' | 'held' | 'sent' | 'skipped' | 'failed';
  title: string;
  text: string;
  people: Person[];
  sendAt?: number;
  sentAt?: number;
  error?: string;
}

interface Row {
  id: string;
  created_at: number;
  updated_at: number;
  status: DeployStatus;
  env: string;
  component: string;
  work_item_id: number | null;
  data: string;
}

export interface ComponentState {
  component: string;
  services: string[];
  dev?: string;
  stg?: string;
  prd?: string;
}

/** Where a release found from a link stands, before it is tracked. */
export type WatchStep = 'pipeline-running' | 'pipeline-failed' | 'awaiting-approval' | 'ready-to-merge' | 'merged' | 'abandoned';

export interface WatchPreview {
  source: 'run' | 'pr';
  url: string;
  env: DeployEnv;
  component: string;
  services: string[];
  releaseTag: string;
  /** What the environment runs now, when it is not already the release. */
  currentTag?: string;
  step: WatchStep;
  /** Pipeline stage, or what the pull request waits for. */
  detail?: string;
  startedAt: number;
  runId?: number;
  runUrl?: string;
  pr?: PrInfo;
  /** The deployment already tracking this release. */
  trackedBy?: string;
}

export interface Analysis {
  workItem: { id: number; title: string; type: string; parentId?: number };
  env: DeployEnv;
  prs: (LinkedPr & { fromParent?: boolean })[];
  /** Tag the task produced when its merged PRs come from a single repository. */
  taskTag?: string;
  /** Tag the task produced, per component its PR repository maps to. */
  componentTags: Record<string, string>;
  components: string[];
  suggested: string[];
  /** True when the suggestion comes from a saved choice rather than a name match. */
  remembered: boolean;
  repos: string[];
  states: ComponentState[];
}

const toDeployment = (r: Row): Deployment => ({ ...(JSON.parse(r.data) as Deployment), id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, status: r.status });

const clean = (value: unknown, fallback: string, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) || fallback : fallback);

const FLOW_RESOURCE = 'https://service.flow.microsoft.com/';
let flowToken: { value: string; until: number } | undefined;

/** Workflow URLs without a `sig` ("Any user in my tenant") need an Entra token for the flow service; your Microsoft sign-in provides it. */
async function flowAuthHeader(url: string): Promise<string | undefined> {
  if (/[?&]sig=/.test(url)) {
    return undefined;
  }
  if (!flowToken || flowToken.until < Date.now()) {
    const r = await execText('az', ['account', 'get-access-token', '--resource', FLOW_RESOURCE, '--query', '[accessToken,expiresOn]', '-o', 'tsv'], { timeoutMs: 30_000 });
    const [token, expires] = r.stdout.trim().split(/\r?\n/);
    if (r.code !== 0 || !token) {
      throw new Error(`The Teams workflow needs your Microsoft sign-in (Settings > Accounts). ${r.stderr.trim().slice(0, 200)}`);
    }
    flowToken = { value: token, until: (Date.parse(expires ?? '') || Date.now() + 30 * 60_000) - 5 * 60_000 };
  }
  return `Bearer ${flowToken.value}`;
}

export function approvalWarning(d: Pick<Deployment, 'pr' | 'approved'>): string | undefined {
  if (!d.pr) {
    return 'The pull request was not found yet.';
  }
  if (d.approved) {
    return undefined;
  }
  const rejected = d.pr.reviewers.filter((r) => r.vote < 0).map((r) => r.name);
  if (rejected.length) {
    return `Rejected or waiting for author: ${rejected.join(', ')}.`;
  }
  const contributors = d.pr.contributors ?? [];
  const pending = contributors.length ? contributors.filter((c) => !c.approved).map((c) => c.name) : d.pr.reviewers.filter((r) => r.vote < 5).map((r) => r.name);
  return pending.length ? `Waiting for the approval of: ${pending.join(', ')}.` : 'The pull request has no reviewers yet.';
}

/** No default announcement channel: paste a Teams workflow webhook in Settings to announce releases. */
export const DEFAULT_TEAMS_WEBHOOK = '';
const ANNOUNCE_DELAY_MS = 10_000;
/** The changelog job adds the contributors shortly after the PR is created; announce without them after this. */
const CONTRIBUTORS_WAIT_MS = 5 * 60_000;

const ENV_LABEL: Record<DeployEnv, string> = { stg: 'stg', prd: 'prd' };
const envName = (env: DeployEnv): string => (env === 'stg' ? 'staging' : 'production');

/** Tag a release to nv copies: dev's for staging, staging's for production. */
const sourceTag = (state: ComponentState, env: DeployEnv): string | undefined => (env === 'stg' ? state.dev : state.stg);

/** When the rollout check started: the merge, or for a release watched after its merge, when watching began. */
export const rolloutStart = (d: Pick<Deployment, 'mergedAt' | 'updatedAt' | 'createdAt' | 'watched'>): number =>
  d.watched ? Math.max(d.mergedAt ?? 0, d.createdAt) : (d.mergedAt ?? d.updatedAt);

/** Sign-off members of the area (the default one when not given). */
function signOffOf(areaName?: string): Person[] | undefined {
  const areas = settings.get<TrackerArea[]>('tracker.areas', []);
  const area = areas.find((a) => a.name === areaName) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
  return area?.signOff?.length ? area.signOff.map((p) => ({ name: p.name, email: p.email })) : undefined;
}

/** Contributors of the release PR, or its reviewers when the changelog lists none. */
export function announcementPeople(pr: PrInfo | undefined): Person[] {
  if (!pr) {
    return [];
  }
  const byName = (name: string): string | undefined => pr.reviewers.find((r) => r.name.toLowerCase() === name.toLowerCase())?.email;
  return pr.contributors?.length ? pr.contributors.map((c) => ({ name: c.name, email: byName(c.name) })) : pr.reviewers.map((r) => ({ name: r.name, email: r.email }));
}

/** Title (app - env - version) and editable text of the announcement; `@Name` tags the person. Production also tags the sign-off members. */
export function teamsMessage(
  d: Pick<Deployment, 'env' | 'component' | 'releaseTag' | 'previousTag' | 'workItemId' | 'workItemTitle' | 'pr' | 'signOff'>,
  people = announcementPeople(d.pr),
): {
  title: string;
  text: string;
  people: Person[];
} {
  const signOff = d.env === 'prd' ? (d.signOff ?? []) : [];
  const lines = [
    d.pr ? `Release PR: ${d.pr.url}` : '',
    people.length ? `Contributors: ${people.map((p) => `@${p.name}`).join(', ')}` : '',
    signOff.length ? `Sign-off: ${signOff.map((p) => `@${p.name}`).join(', ')}` : '',
    d.workItemId ? `Work item: #${d.workItemId}${d.workItemTitle ? ` ${d.workItemTitle}` : ''}` : '',
    d.previousTag ? `Currently on ${ENV_LABEL[d.env]}: ${d.previousTag}` : '',
    people.length || signOff.length ? 'Please review and approve the PR.' : '',
  ].filter(Boolean);
  const tagged = [...people, ...signOff.filter((s) => !people.some((p) => p.name.toLowerCase() === s.name.toLowerCase()))];
  return { title: `${d.component} - ${ENV_LABEL[d.env]} - ${d.releaseTag}`, text: lines.join('\n'), people: tagged };
}

/** Adaptive card for a Teams workflow: `@Name` of a known person becomes a mention, URLs become links. */
export function teamsCard(title: string, text: string, people: Person[], prUrl?: string): unknown {
  const tagged = people.filter((p): p is Required<Person> => !!p.email && text.includes(`@${p.name}`));
  let body = text.replace(/(?<!\]\()\bhttps?:\/\/[^\s)]+/g, (url) => `[${url}](${url})`);
  for (const p of tagged) {
    body = body.split(`@${p.name}`).join(`<at>${p.name}</at>`);
  }
  const card = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body: [
      { type: 'TextBlock', weight: 'Bolder', size: 'Medium', wrap: true, text: title },
      ...body
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => ({ type: 'TextBlock', wrap: true, spacing: 'Small', text: l })),
    ],
    actions: prUrl ? [{ type: 'Action.OpenUrl', title: 'Open pull request', url: prUrl }] : [],
    msteams: { width: 'Full', entities: tagged.map((p) => ({ type: 'mention', text: `<at>${p.name}</at>`, mentioned: { id: p.email, name: p.name } })) },
  };
  // Workflows that post the whole body need the card at the top; the Teams webhook template reads attachments.
  return { ...card, attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }] };
}

/** Old pods that stopped logging this long ago count as gone. */
const OLD_POD_QUIET_MS = 5 * 60_000;

/**
 * Rollout state from Datadog log rows (service, image_tag or version, last_seen): done when the release tag or a later one
 * logs and no older tag logged recently. A service without recent versioned logs (quiet, or logs without a tag)
 * is done only when `trustGit`: the GitOps repository already has the tag or a later one.
 */
export function rolloutFromLogs(
  services: string[],
  releaseTag: string,
  rows: Record<string, string>[],
  now: number,
  trustGit = false,
): { ok: boolean; detail: string; versions: { service: string; version: string }[] } {
  const per = services.map((service) => {
    const seen = rows
      .filter((r) => r.service === service && (r.image_tag || r.version))
      .map((r) => ({ tag: r.image_tag || r.version, at: Date.parse(r.last_seen ?? '') || now }));
    const current = seen.filter((s) => atLeastVersion(s.tag, releaseTag));
    const others = seen.filter((s) => !atLeastVersion(s.tag, releaseTag) && now - s.at < OLD_POD_QUIET_MS);
    const otherTags = [...new Set(others.map((o) => o.tag))].join(', ');
    const running = current.map((s) => s.tag).sort(compareVersions).pop() ?? releaseTag;
    const label = sameVersion(running, releaseTag) ? releaseTag : `${running} (includes ${releaseTag})`;
    const silent = !current.length && !others.length;
    const ok = silent ? trustGit : current.length > 0 && others.length === 0;
    const detail = silent
      ? `${service}: ${seen.length ? 'no recent logs with a version' : 'no logs with a version in the last hour'}${trustGit ? `; the GitOps repository has ${releaseTag} or later` : ''}`
      : !current.length
        ? `${service}: still ${otherTags}`
        : others.length
          ? `${service}: ${label} started, ${otherTags} still running`
          : `${service}: ${label} running`;
    return { service, version: current.length ? running : (seen[0]?.tag ?? ''), ok, detail };
  });
  return { ok: per.length > 0 && per.every((p) => p.ok), detail: per.map((p) => p.detail).join('; '), versions: per.map(({ service, version }) => ({ service, version })) };
}

/**
 * Whether to release a component now, from the same checks the Deploy dialog warns about:
 * the task tag must already be on the source branch, and the environment must not run it yet.
 */
/** Where a release pull request stands, and what it waits for. */
export function prStep(pr: PrInfo): { step: WatchStep; detail: string } {
  if (pr.status === 'completed') {
    return { step: 'merged', detail: 'Merged; the rollout is checked next' };
  }
  if (pr.status === 'abandoned') {
    return { step: 'abandoned', detail: 'The pull request was abandoned' };
  }
  if (isApproved(pr)) {
    return { step: 'ready-to-merge', detail: 'Every reviewer approved' };
  }
  const people = pr.contributors.length ? pr.contributors : pr.reviewers.map((r) => ({ approved: r.vote >= 5 }));
  const rejected = pr.reviewers.filter((r) => r.vote < 0).length;
  const approved = people.filter((p) => p.approved).length;
  return {
    step: 'awaiting-approval',
    detail: rejected ? `${rejected} reviewer${rejected > 1 ? 's' : ''} waiting or rejected` : `${approved} of ${people.length} ${pr.contributors.length ? 'contributors' : 'reviewers'} approved`,
  };
}

export function releaseDecision(env: DeployEnv, taskTag: string | undefined, state: Pick<ComponentState, 'dev' | 'stg' | 'prd'>): { kind: 'start' | 'wait' | 'already'; detail: string } {
  const release = env === 'stg' ? state.dev : state.stg;
  const current = env === 'stg' ? state.stg : state.prd;
  const source = env === 'stg' ? 'dev' : 'staging';
  if (!release) {
    return { kind: 'wait', detail: `no tag found on the ${source} branch` };
  }
  if (taskTag && current && compareVersions(current, taskTag) >= 0) {
    return { kind: 'already', detail: `${envName(env)} already runs ${current} (includes ${taskTag})` };
  }
  if (taskTag && compareVersions(release, taskTag) < 0) {
    return { kind: 'wait', detail: `${source} is at ${release}, waiting for the task tag ${taskTag} to reach it` };
  }
  if (!taskTag && current && compareVersions(current, release) >= 0) {
    return { kind: 'already', detail: `${envName(env)} already runs ${current}${sameVersion(current, release) ? '' : ` (includes ${release})`}` };
  }

  return { kind: 'start', detail: `release ${release}${taskTag && compareVersions(release, taskTag) > 0 ? ` (ahead of the task tag ${taskTag}: includes later changes)` : ''}` };
}

export function normalizeDeployConfig(rest: Partial<DeployConfig>, current: DeployConfig): DeployConfig {
  const next: DeployConfig = {
    ...current,
    ...rest,
    datadogEnv: { ...current.datadogEnv, ...rest.datadogEnv },
    argocdUrl: { ...current.argocdUrl, ...rest.argocdUrl },
  };
  for (const env of ['stg', 'prd'] as const) {
    const url = String(next.argocdUrl[env] ?? '').trim().replace(/\/+$/, '');
    if (url && !/^https:\/\//i.test(url)) {
      throw new Error('Argo CD URLs must start with https://');
    }
    next.argocdUrl[env] = url;
  }

  return next;
}

export function checkTeamsWebhook(url: string): void {
  if (url && !/^https:\/\/[^/]+\.(logic\.azure\.com|powerplatform\.com|office\.com|webhook\.office\.com)(:\d+)?\//i.test(url)) {
    throw new Error('The Teams webhook must be a Power Automate / Teams Workflows https URL.');
  }
}

export class DeployService {
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private readonly supersededAt = new Map<string, number>();

  config(): DeployConfig {
    const saved = settings.get<Partial<DeployConfig>>('deploy.config', {});
    return {
      ...DEFAULT_DEPLOY_CONFIG,
      ...saved,
      datadogEnv: { ...DEFAULT_DEPLOY_CONFIG.datadogEnv, ...saved.datadogEnv },
      argocdUrl: {
        stg: saved.argocdUrl?.stg || DEFAULT_DEPLOY_CONFIG.argocdUrl.stg,
        prd: saved.argocdUrl?.prd || DEFAULT_DEPLOY_CONFIG.argocdUrl.prd,
      },
    };
  }

  configView(): DeployConfig & { argocdToken: { stg: boolean; prd: boolean }; teamsWebhook: boolean; teamsWebhookDefault: string } {
    return {
      ...this.config(),
      argocdToken: { stg: secrets.has('deploy.argocdToken.stg'), prd: secrets.has('deploy.argocdToken.prd') },
      teamsWebhook: secrets.has('deploy.teamsWebhook'),
      teamsWebhookDefault: DEFAULT_TEAMS_WEBHOOK,
    };
  }

  private webhook(): string {
    return secrets.get('deploy.teamsWebhook') || DEFAULT_TEAMS_WEBHOOK;
  }

  saveConfig(body: Partial<DeployConfig> & { argocdToken?: { stg?: string; prd?: string }; teamsWebhook?: string }): ReturnType<DeployService['configView']> {
    const { argocdToken, teamsWebhook, ...rest } = body;
    const next = normalizeDeployConfig(rest, this.config());
    for (const env of ['stg', 'prd'] as const) {
      if (argocdToken?.[env] !== undefined) {
        secrets.set(`deploy.argocdToken.${env}`, argocdToken[env]);
      }
    }
    if (teamsWebhook !== undefined) {
      checkTeamsWebhook(teamsWebhook);
      secrets.set('deploy.teamsWebhook', teamsWebhook);
    }
    settings.set('deploy.config', next);
    return this.configView();
  }

  client(): DeployClient {
    return new DeployClient(this.config());
  }

  githubOrgs(): string[] {
    return monitoring.config()?.githubOrgs.filter(Boolean) ?? [];
  }

  repoComponents(): Record<string, string> {
    return settings.get<Record<string, string>>('deploy.repoComponents', {});
  }

  rememberComponent(repo: string, component: string): void {
    settings.set('deploy.repoComponents', { ...this.repoComponents(), [repo.toLowerCase()]: component });
  }

  async componentState(component: string): Promise<ComponentState> {
    return { component, ...(await this.client().componentTags(component)) };
  }

  /**
   * GitOps components a merged commit ships, each with its release tag series; undefined when unknown.
   * A repository that builds several components (one `<component>-build.yaml` each) ships those whose trigger paths it changed.
   */
  async componentsForCommit(repo: string, sha: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
    const saved = this.repoComponents()[repo.toLowerCase()] ?? this.repoComponents()[repo.split('/').pop()!.toLowerCase()];
    const candidates = saved ? [saved] : guessComponents(repo, await this.client().components('stg'));
    if (!candidates.length) {
      return undefined;
    }
    const builds = await Promise.all(candidates.map(async (component) => ({ component, build: await githubComponentBuild(repo, component) })));
    if (candidates.length === 1) {
      return [{ component: candidates[0], tagPrefix: builds[0].build?.tagPrefix ?? '' }];
    }
    if (builds.some((b) => !b.build)) {
      return undefined;
    }
    const files = await githubChangedFiles(repo, sha);

    return builds.filter((b) => files.some((f) => matchesTriggerPaths(f, b.build!.paths))).map((b) => ({ component: b.component, tagPrefix: b.build!.tagPrefix }));
  }

  /** Argo CD application named after the service; `expected` picks its tag among the images (sidecars included). */
  private async argoApp(base: string, token: string, service: string, expected?: string): Promise<{ version: string; synced: boolean; healthy: boolean }> {
    const res = await fetch(`${base}/api/v1/applications/${encodeURIComponent(service)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      throw new Error(`Argo CD ${res.status} for ${service}`);
    }
    const app = (await res.json()) as { status?: { sync?: { status?: string }; health?: { status?: string }; summary?: { images?: string[] } } };
    const images = app.status?.summary?.images ?? [];
    const tag = (i: string): string => i.split(':').pop() ?? '';
    const image = images.find((i) => atLeastVersion(tag(i), expected)) ?? images.find((i) => i.split(':')[0].includes(service)) ?? images[0];
    return { version: image ? tag(image) : '', synced: app.status?.sync?.status === 'Synced', healthy: app.status?.health?.status === 'Healthy' };
  }

  /** Image tag check in Datadog logs for any environment (dev included); `trustGit` when the GitOps repository already has the tag. */
  async checkDatadog(services: string[], releaseTag: string, ddEnv: string, trustGit = false): Promise<Rollout> {
    return this.verifyDatadog({ services, releaseTag }, ddEnv, trustGit);
  }

  /** Components of the environment's release pipeline. */
  components(env: DeployEnv): Promise<string[]> {
    return this.client().components(env);
  }

  async analyze(workItemId: number, env: DeployEnv): Promise<Analysis> {
    const client = this.client();
    const githubOrgs = this.githubOrgs();
    const [info, components] = await Promise.all([client.linkedPrs(workItemId, githubOrgs), client.components(env)]);
    let prs: Analysis['prs'] = info.prs;
    if (!prs.length && info.parentId) {
      prs = (await client.linkedPrs(info.parentId, githubOrgs)).prs.map((p) => ({ ...p, fromParent: true }));
    }
    const merged = prs.filter((p) => p.merged);
    const repos = [...new Set((merged.length ? merged : prs).map((p) => p.repo))];
    const saved = this.repoComponents();
    const remembered = repos.map((r) => saved[r.toLowerCase()]).filter((c): c is string => !!c && components.includes(c));
    const suggested = [...new Set(remembered.length ? remembered : repos.flatMap((r) => guessComponents(r, components)))];
    const componentTags: Record<string, string> = {};
    for (const p of merged.filter((x) => x.tag)) {
      const saved = this.repoComponents()[p.repo.toLowerCase()];
      for (const c of saved ? [saved] : guessComponents(p.repo, components)) {
        if (!componentTags[c] || compareVersions(p.tag!, componentTags[c]) > 0) {
          componentTags[c] = p.tag!;
        }
      }
    }
    const tagged = merged.filter((p) => p.tag);
    return {
      workItem: { id: workItemId, title: info.title, type: info.type, parentId: info.parentId },
      env,
      prs,
      taskTag: new Set(tagged.map((p) => p.repo)).size === 1 ? tagged.map((p) => p.tag!).sort(compareVersions).pop() : undefined,
      componentTags,
      components,
      suggested,
      remembered: remembered.length > 0,
      repos,
      states: await Promise.all(suggested.map((c) => this.componentState(c))),
    };
  }

  list(limit = 50): Deployment[] {
    return all<Row>('SELECT * FROM deployments ORDER BY created_at DESC LIMIT ?', limit).map(toDeployment);
  }

  get(id: string): Deployment | undefined {
    const row = one<Row>('SELECT * FROM deployments WHERE id = ?', id);
    return row && toDeployment(row);
  }

  private save(d: Deployment): Deployment {
    d.updatedAt = Date.now();
    const { id, createdAt, updatedAt, status, env, component, workItemId, ...rest } = d;
    dbRun(
      `INSERT INTO deployments(id, created_at, updated_at, status, env, component, work_item_id, data) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status, data = excluded.data`,
      id,
      createdAt,
      updatedAt,
      status,
      env,
      component,
      workItemId ?? null,
      JSON.stringify({ ...rest, env, component, workItemId }),
    );
    bus.publish('deploy', { id, status });
    return d;
  }

  private log(d: Deployment, text: string, level: DeployEvent['level'] = 'info'): void {
    d.events.push({ at: Date.now(), text, level });
  }

  async start(input: {
    env: DeployEnv;
    component: string;
    workItemId?: number;
    workItemTitle?: string;
    taskTag?: string;
    repo?: string;
    remember?: boolean;
    area?: string;
  }): Promise<Deployment> {
    const { env, component } = input;
    const client = this.client();
    const components = await client.components(env);
    if (!components.includes(component)) {
      throw new Error(`"${component}" is not a component of the ${env} release pipeline.`);
    }
    if (this.list(200).some((d) => d.component === component && d.env === env && ACTIVE.includes(d.status))) {
      throw new Error(`A ${env} deployment of ${component} is already in progress.`);
    }
    const state = await this.componentState(component);
    const releaseTag = env === 'stg' ? state.dev : state.stg;
    if (!releaseTag) {
      throw new Error(`No image tag found for ${component} on the ${BRANCHES[env].source} branch.`);
    }
    if (input.remember && input.repo) {
      this.rememberComponent(input.repo, component);
    }
    const queued = await client.queueRelease(env, component, releaseTag.replace(/^v/i, ''));
    const d: Deployment = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'queued',
      env,
      component,
      services: state.services,
      workItemId: input.workItemId,
      workItemTitle: input.workItemTitle,
      taskTag: input.taskTag,
      releaseTag,
      previousTag: env === 'stg' ? state.stg : state.prd,
      runId: queued.id,
      runUrl: queued.url,
      approved: false,
      signOff: env === 'prd' ? signOffOf(input.area) : undefined,
      events: [],
    };
    this.log(d, `Queued the ${env === 'stg' ? 'dev-to-stg' : 'stg-to-prd'} release pipeline for ${component} ${releaseTag} (run ${queued.id}).`);
    this.save(d);
    this.schedulePoll(5000);
    return d;
  }

  /** Reads the release behind a pipeline run or release pull request link, without tracking it yet. */
  async inspect(url: string): Promise<WatchPreview> {
    const cfg = this.config();
    const client = this.client();
    const link = parseReleaseLink(url, cfg);
    let preview: Omit<WatchPreview, 'services' | 'currentTag' | 'trackedBy'>;
    if (link.kind === 'run') {
      const run = await client.build(link.runId);
      const env: DeployEnv | undefined = run.pipelineId === cfg.stgPipelineId ? 'stg' : run.pipelineId === cfg.prdPipelineId ? 'prd' : undefined;
      if (!env) {
        throw new Error(`Run ${link.runId} is not a run of the release pipelines (${cfg.stgPipelineId} dev to stg, ${cfg.prdPipelineId} stg to prd).`);
      }
      const component = run.parameters.component;
      const releaseNumber = run.parameters.releaseNumber;
      if (!component || !releaseNumber) {
        throw new Error(`Run ${link.runId} has no component or release number parameter.`);
      }
      const state = await this.componentState(component);
      const startedAt = run.createdAt ? new Date(run.createdAt).getTime() : Date.now();
      const base = { source: 'run' as const, url: run.url, env, component, releaseTag: releaseTagOf(releaseNumber, sourceTag(state, env)), startedAt, runId: link.runId, runUrl: run.url };
      if (run.state !== 'completed') {
        preview = { ...base, step: 'pipeline-running', detail: await pipelinePositionOf(run.url).catch(() => undefined) };
      } else if (run.result !== 'succeeded') {
        preview = { ...base, step: 'pipeline-failed', detail: `The pipeline ${run.result ?? 'failed'}.` };
      } else {
        const pr = await client.findPr(env, component);
        // The pipeline reuses an active PR; a closed one older than the run belongs to an earlier release.
        const own = pr && (pr.status === 'active' || new Date(pr.createdAt ?? 0).getTime() >= startedAt) ? pr : undefined;
        preview = own ? { ...base, ...prStep(own), pr: own } : { ...base, step: 'pipeline-running', detail: 'Pipeline succeeded; waiting for its pull request' };
      }
    } else {
      const pr = await client.pr(link.prId);
      const branch = releaseBranch(pr.sourceBranch ?? '', pr.targetBranch ?? '');
      if (!branch) {
        throw new Error(`Pull request ${pr.id} (${pr.sourceBranch ?? '?'} into ${pr.targetBranch ?? '?'}) is not a release pull request.`);
      }
      const state = await this.componentState(branch.component);
      const releaseTag = await this.prReleaseTag(pr, branch.component, sourceTag(state, branch.env));
      if (!releaseTag) {
        throw new Error(`No image tag found for ${branch.component} in pull request ${pr.id}.`);
      }
      preview = { source: 'pr', url: pr.url, ...branch, releaseTag, startedAt: pr.createdAt ? new Date(pr.createdAt).getTime() : Date.now(), ...prStep(pr), pr };
    }
    const state = await this.componentState(preview.component);
    const current = state[preview.env];
    // A failed or stopped record does not block watching the release again.
    const trackedBy = this.list(200).find(
      (d) =>
        !['failed', 'cancelled'].includes(d.status) &&
        ((link.kind === 'run' && d.runId === link.runId) ||
          (link.kind === 'pr' && d.pr?.id === link.prId) ||
          (d.env === preview.env && d.component === preview.component && ACTIVE.includes(d.status) && sameVersion(d.releaseTag, preview.releaseTag))),
    )?.id;
    return { ...preview, services: state.services, currentTag: current && !sameVersion(current, preview.releaseTag) ? current : undefined, trackedBy };
  }

  /**
   * The tag a release pull request ships. Release branches are reused by every release candidate, so for a merged PR the
   * branch now may hold a later tag: read it at the commit the PR merged, then from the release number in its title.
   */
  private async prReleaseTag(pr: PrInfo, component: string, fallback?: string): Promise<string | undefined> {
    const client = this.client();
    const first = (list: { tag?: string }[]): string | undefined => list.find((s) => s.tag)?.tag;
    if (pr.mergeSourceCommit) {
      const atCommit = first(await client.serviceTags(component, { commit: pr.mergeSourceCommit }));
      if (atCommit) {
        return atCommit;
      }
    }
    const inTitle = releaseNumberInTitle(pr.title);
    if (inTitle) {
      return releaseTagOf(inTitle, fallback);
    }
    if (pr.status === 'active' && pr.sourceBranch) {
      return first(await client.serviceTags(component, pr.sourceBranch)) ?? fallback;
    }
    return fallback;
  }

  /** Tracks a release someone else started, from the step it is at; the rest (approvals, merge, rollout) continues here. */
  async watch(input: { url: string; workItemId?: number; workItemTitle?: string; area?: string }): Promise<{ deployment: Deployment; existing: boolean }> {
    const p = await this.inspect(input.url);
    if (p.trackedBy) {
      return { deployment: this.getOrThrow(p.trackedBy), existing: true };
    }
    if (p.step === 'pipeline-failed') {
      throw new Error(`${p.detail} Nothing to watch: start a new release instead.`);
    }
    if (p.step === 'abandoned') {
      throw new Error(`Pull request ${p.pr?.id} was abandoned. Nothing to watch: start a new release instead.`);
    }
    const status: DeployStatus = p.step === 'pipeline-running' ? 'queued' : p.step === 'merged' ? 'merged' : 'awaiting-approval';
    const d: Deployment = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status,
      env: p.env,
      component: p.component,
      services: p.services,
      workItemId: input.workItemId,
      workItemTitle: input.workItemTitle,
      releaseTag: p.releaseTag,
      previousTag: p.currentTag,
      runId: p.runId,
      runUrl: p.runUrl,
      pr: p.pr,
      approved: !!p.pr && isApproved(p.pr),
      // Already approved before watching: not worth a "ready to merge" notification.
      notifiedApproval: !!p.pr && isApproved(p.pr),
      mergedAt: p.step === 'merged' ? (p.pr?.closedAt ? new Date(p.pr.closedAt).getTime() : Date.now()) : undefined,
      signOff: p.env === 'prd' ? signOffOf(input.area) : undefined,
      watched: { from: p.source, url: p.url, startedAt: p.startedAt },
      events: [],
    };
    const what = p.source === 'run' ? `release pipeline run ${p.runId}` : `release pull request ${p.pr?.id}`;
    this.log(d, `Watching ${what}: ${p.component} ${p.releaseTag} to ${envName(p.env)}, started outside Orrery. The Teams announcement is not sent automatically.`);
    this.save(d);
    await this.advance(d);
    return { deployment: this.get(d.id) ?? d, existing: false };
  }

  async refresh(id: string): Promise<Deployment> {
    const d = this.get(id);
    if (!d) {
      throw new Error('Deployment not found.');
    }
    await this.advance(d);
    return d;
  }

  cancel(id: string): Deployment {
    const d = this.get(id);
    if (!d) {
      throw new Error('Deployment not found.');
    }
    d.status = 'cancelled';
    this.log(d, 'Stopped tracking. The pipeline and the pull request were not changed.', 'warn');
    return this.save(d);
  }

  async merge(id: string, bypass: boolean): Promise<Deployment> {
    const d = this.get(id);
    if (!d) {
      throw new Error('Deployment not found.');
    }
    const client = this.client();
    if (!d.pr) {
      throw new Error('The pull request was not found yet.');
    }
    d.pr = await client.pr(d.pr.id);
    d.approved = isApproved(d.pr);
    if (d.pr.status !== 'active') {
      throw new Error(`The pull request is ${d.pr.status}.`);
    }
    const warning = approvalWarning(d);
    if (warning && !bypass) {
      throw Object.assign(new Error(warning), { statusCode: 409 });
    }
    if (warning && d.env !== 'stg') {
      throw Object.assign(new Error(`${warning} Bypassing approvals is only allowed for staging.`), { statusCode: 409 });
    }
    if (!d.pr.mergeSourceCommit) {
      throw new Error('The pull request has no source commit yet.');
    }
    await client.completePr(d.pr.id, d.pr.mergeSourceCommit, warning ? `Orrery: merged by the developer without all approvals (${warning})` : undefined);
    d.bypassed = !!warning;
    d.status = 'merged';
    d.mergedAt = Date.now();
    this.log(d, warning ? `Merged the pull request without all approvals. ${warning}` : 'Merged the pull request.', warning ? 'warn' : 'info');
    this.save(d);
    this.schedulePoll(30_000);
    return d;
  }

  /** The stored announcement, or a draft (with e-mails looked up so people can be tagged). */
  async draft(d: Deployment): Promise<Announcement> {
    if (d.announcement) {
      return d.announcement;
    }
    return { status: 'held', ...teamsMessage(d, await this.resolvePeople(d)) };
  }

  private async resolvePeople(d: Deployment): Promise<Person[]> {
    const client = this.client();
    return Promise.all(announcementPeople(d.pr).map(async (p) => ({ name: p.name, email: p.email ?? (await client.emailOf(p.name)) })));
  }

  /** Edits the message; any edit stops the countdown so nothing is sent half-written. */
  async holdAnnouncement(id: string, edit: { title?: string; text?: string }): Promise<Deployment> {
    const d = this.getOrThrow(id);
    const a = await this.draft(d);
    if (a.status === 'sent') {
      throw new Error('The announcement was already sent.');
    }
    d.announcement = { ...a, status: 'held', sendAt: undefined, title: clean(edit.title, a.title, 200), text: clean(edit.text, a.text, 4000) };
    return this.save(d);
  }

  skipAnnouncement(id: string): Deployment {
    const d = this.getOrThrow(id);
    if (d.announcement?.status === 'sent') {
      throw new Error('The announcement was already sent.');
    }
    d.announcement = { ...(d.announcement ?? { ...teamsMessage(d) }), status: 'skipped', sendAt: undefined };
    this.log(d, 'Teams announcement not sent.');
    return this.save(d);
  }

  async sendAnnouncement(id: string, edit: { title?: string; text?: string } = {}): Promise<Deployment> {
    const d = this.getOrThrow(id);
    const a = await this.draft(d);
    const title = clean(edit.title, a.title, 200);
    const text = clean(edit.text, a.text, 4000);
    try {
      const url = this.webhook();
      if (!url) {
        throw new Error('No Teams webhook: paste one in Settings > Deployments.');
      }
      const auth = await flowAuthHeader(url);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
        body: JSON.stringify(teamsCard(title, text, a.people, d.pr?.url)),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`Teams ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }
      d.announcement = { ...a, title, text, status: 'sent', sendAt: undefined, sentAt: Date.now(), error: undefined };
      this.log(d, 'Posted the announcement to Teams.');
    } catch (e) {
      d.announcement = { ...a, title, text, status: 'failed', sendAt: undefined, error: errorMessage(e) };
      this.log(d, `Could not post to Teams: ${errorMessage(e)}`, 'error');
    }
    return this.save(d);
  }

  /** Drafts the announcement once the PR lists its contributors, and sends it after a short countdown. */
  private async prepareAnnouncement(d: Deployment): Promise<void> {
    d.announcement = { status: 'pending', ...teamsMessage(d, await this.resolvePeople(d)), sendAt: Date.now() + ANNOUNCE_DELAY_MS };
    this.log(d, 'Teams announcement ready; it is sent in 10 seconds unless you edit or cancel it.');
    this.notify(d, 'deployment', '- release PR is open', 'The Teams announcement goes out in 10 seconds.');
    setTimeout(() => void this.sendDue(d.id), ANNOUNCE_DELAY_MS + 200).unref();
  }

  private async sendDue(id: string): Promise<void> {
    const d = this.get(id);
    if (d?.announcement?.status === 'pending' && (d.announcement.sendAt ?? 0) <= Date.now()) {
      await this.sendAnnouncement(id);
    }
  }

  private notify(d: Deployment, kind: NotificationKind, what: string, body: string): void {
    notify({ kind, title: `${d.component} ${d.releaseTag} ${what}`, body, link: `/deployments/${d.id}`, tag: `deploy-${d.id}` });
  }

  private getOrThrow(id: string): Deployment {
    const d = this.get(id);
    if (!d) {
      throw Object.assign(new Error('Deployment not found.'), { statusCode: 404 });
    }
    return d;
  }

  /** Moves a deployment one step forward from the live state of the pipeline, PR and cluster. */
  private async advance(d: Deployment): Promise<void> {
    const client = this.client();
    const before = JSON.stringify([d.status, d.pr, d.rollout?.ok, d.rollout?.detail, d.announcement?.status]);
    const announcementBefore = JSON.stringify(d.announcement ?? null);
    const statusBefore = d.status;
    try {
      if (d.status === 'queued' && d.runId) {
        const r = await client.run(d.env, d.runId);
        if (r.state === 'completed' && r.result !== 'succeeded') {
          d.status = 'failed';
          d.error = `The release pipeline ${r.result ?? 'failed'}.`;
          this.log(d, d.error, 'error');
        } else if (r.state === 'completed') {
          this.log(d, 'The release pipeline succeeded.');
          d.status = 'awaiting-approval';
        }
      }
      if (d.status === 'awaiting-approval' || d.status === 'ready-to-merge') {
        const pr = d.pr ? await client.pr(d.pr.id) : await client.findPr(d.env, d.component);
        // The pipeline reuses an active PR; an old closed one belongs to an earlier release.
        if (pr && (d.pr || pr.status === 'active' || new Date(pr.createdAt ?? 0).getTime() >= (d.watched?.startedAt ?? d.createdAt))) {
          if (!d.pr) {
            this.log(d, `Found pull request ${pr.id}.`);
            d.prFoundAt = Date.now();
          }
          d.pr = pr;
          d.approved = isApproved(pr);
          // Only deployments that saw their PR appear announce it (older records predate the feature); a watched release's starter announces it.
          if (
            pr.status === 'active' &&
            d.prFoundAt &&
            !d.watched &&
            !d.announcement &&
            this.config().teamsAnnounce &&
            !!this.webhook() &&
            (pr.contributors.length > 0 || Date.now() - d.prFoundAt > CONTRIBUTORS_WAIT_MS)
          ) {
            await this.prepareAnnouncement(d);
          }
          if (pr.status === 'completed') {
            d.status = 'merged';
            d.mergedAt = pr.closedAt ? new Date(pr.closedAt).getTime() : Date.now();
            this.log(d, 'The pull request was merged outside Orrery.');
          } else if (pr.status === 'abandoned') {
            d.status = 'cancelled';
            this.log(d, 'The pull request was abandoned.', 'warn');
          } else {
            d.status = d.approved ? 'ready-to-merge' : 'awaiting-approval';
            if (!d.approved) {
              d.notifiedApproval = false;
            }
            if (d.approved && !d.notifiedApproval) {
              d.notifiedApproval = true;
              this.log(d, 'Every reviewer approved. Ready to merge.');
              this.notify(d, 'prReady', 'is approved', `Every reviewer approved. Merge it to ship to ${envName(d.env)}.`);
            }
          }
        }
      }
      if ((d.status === 'awaiting-approval' || d.status === 'ready-to-merge') && Date.now() - (this.supersededAt.get(d.id) ?? 0) > SUPERSEDED_CHECK_MS) {
        this.supersededAt.set(d.id, Date.now());
        const running = (await this.componentState(d.component))[d.env];
        if (atLeastVersion(running, d.releaseTag)) {
          // Another release shipped this tag or a later one: waiting for this PR would never end.
          d.status = 'merged';
          d.mergedAt = Date.now();
          this.log(d, `${envName(d.env)} already runs ${running}, which includes ${d.releaseTag}; this release PR is no longer needed${d.pr ? ` (abandon PR ${d.pr.id})` : ''}. Checking the rollout.`, 'warn');
        }
      }
      if (d.status === 'merged') {
        d.rollout = await this.verify(d);
        if (d.rollout.ok) {
          d.status = 'deployed';
          this.log(d, `Rolled out: ${d.rollout.detail}`);
        } else if (Date.now() - rolloutStart(d) > VERIFY_WINDOW_MS) {
          d.status = 'failed';
          d.error = `The rollout was not confirmed within an hour: ${d.rollout.detail}`;
          this.log(d, d.error, 'warn');
        }
      }
    } catch (e) {
      d.error = errorMessage(e);
    }
    if (d.status !== statusBefore) {
      const update: Partial<Record<DeployStatus, [string, string]>> = {
        'awaiting-approval': ['- pipeline succeeded', 'The release PR is waiting for approval.'],
        merged: ['is merged', `Rolling out to ${envName(d.env)}.`],
        deployed: [`is live on ${envName(d.env)}`, 'The rollout is confirmed.'],
        failed: ['failed', d.error ?? 'The deployment failed.'],
        cancelled: ['was cancelled', 'The pull request was abandoned.'],
      };
      const u = update[d.status];
      if (u && !(d.status === 'awaiting-approval' && statusBefore !== 'queued')) {
        this.notify(d, 'deployment', u[0], u[1]);
      }
    }
    if (JSON.stringify([d.status, d.pr, d.rollout?.ok, d.rollout?.detail, d.announcement?.status]) !== before || d.error) {
      if (JSON.stringify(d.announcement ?? null) === announcementBefore) {
        // The user may have edited or sent it while this ran.
        d.announcement = this.get(d.id)?.announcement;
      }
      this.save(d);
    }
  }

  /** Argo CD application pages of the deployment's services (the Argo CD application is named after the service). */
  argocdLinks(d: Pick<Deployment, 'env' | 'services'>): { service: string; url: string }[] {
    const base = this.config().argocdUrl[d.env];
    return base ? d.services.map((service) => ({ service, url: `${base}/applications/argocd/${encodeURIComponent(service)}` })) : [];
  }

  /** Checks the running version with Argo CD when configured, otherwise from Datadog logs (the GitOps repository backs quiet services). */
  async verify(d: Pick<Deployment, 'env' | 'services' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<Rollout> {
    const cfg = this.config();
    const url = cfg.argocdUrl[d.env];
    const token = secrets.get(`deploy.argocdToken.${d.env}`);
    if (url && token) {
      try {
        const apps = await Promise.all(d.services.map(async (service) => ({ service, ...(await this.argoApp(url, token, service, d.releaseTag)) })));
        const ok = apps.length > 0 && apps.every((a) => atLeastVersion(a.version, d.releaseTag) && a.synced && a.healthy);
        return {
          method: 'argocd',
          checkedAt: Date.now(),
          ok,
          versions: apps.map(({ service, version }) => ({ service, version })),
          detail: apps.map((a) => `${a.service} ${a.version || '?'} ${a.synced ? 'synced' : 'out of sync'}, ${a.healthy ? 'healthy' : 'not healthy'}`).join('; '),
        };
      } catch (e) {
        // Fall back to Datadog when Argo CD is unreachable.
        const fallback = await this.verifyDatadog(d, cfg.datadogEnv[d.env], await this.gitHasTag(d));
        return { ...fallback, detail: `${fallback.detail} (Argo CD: ${errorMessage(e)})` };
      }
    }
    return this.verifyDatadog(d, cfg.datadogEnv[d.env], await this.gitHasTag(d));
  }

  /** The environment's the GitOps repository branch has the release tag or a later one, merged long enough ago for Argo CD to sync it. */
  private async gitHasTag(d: Pick<Deployment, 'env' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<boolean> {
    if (!d.component || (d.mergedAt && Date.now() - d.mergedAt < ROLLOUT_GRACE_MS)) {
      return false;
    }
    try {
      return atLeastVersion((await this.componentState(d.component))[d.env], d.releaseTag);
    } catch {
      return false;
    }
  }

  private async verifyDatadog(d: Pick<Deployment, 'services' | 'releaseTag'>, env: string, trustGit = false): Promise<Rollout> {
    const server = monitoring.datadogServer();
    if (!server || !d.services.length) {
      const why = server ? 'No services known for this component' : 'Neither Argo CD nor a Datadog MCP server is configured';
      return { method: 'none', checkedAt: Date.now(), ok: trustGit, detail: trustGit ? `${why}; the GitOps repository has ${d.releaseTag} or later.` : `${why}.` };
    }
    const quote = (s: string): string => s.replace(/[^\w.-]/g, '');
    const result = await upstream.callTool(
      server,
      'analyze_datadog_logs',
      {
        sql_query: 'SELECT service, image_tag, version, max(timestamp) AS last_seen, count(*) AS c FROM logs GROUP BY service, image_tag, version ORDER BY last_seen DESC LIMIT 50',
        // Kubernetes logs carry the container tag as image_tag; version is often empty.
        extra_columns: [{ name: 'image_tag', type: 'varchar' }],
        filter: `service:(${d.services.map(quote).join(' OR ')}) env:${quote(env)}`,
        from: 'now-1h',
        to: 'now',
        telemetry: { intent: 'Check which image tag of a service is running after a deployment' },
      },
      'deploy',
    );
    const text = (result.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    if (result.isError) {
      return { method: 'datadog', checkedAt: Date.now(), ok: false, detail: `Datadog: ${text.slice(0, 300)}` };
    }
    return { method: 'datadog', checkedAt: Date.now(), ...rolloutFromLogs(d.services, d.releaseTag, parseTsv(text), Date.now(), trustGit) };
  }

  private async poll(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      for (const d of this.list(200)) {
        if (d.announcement?.status === 'pending') {
          // Covers a restart during the countdown.
          await this.sendDue(d.id);
        }
        if (ACTIVE.includes(d.status)) {
          await this.advance(this.get(d.id) ?? d);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private schedulePoll(delayMs: number): void {
    setTimeout(() => void this.poll(), delayMs).unref();
  }

  init(): void {
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref();
  }

  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }
}

export const deployments = new DeployService();
