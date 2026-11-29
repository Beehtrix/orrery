import { all, one, run as dbRun } from '../db.js';
import { bus, type NotificationKind, notify } from '../events.js';
import { monitoring } from '../monitoring/service.js';
import { adoptWebhook, announcementChannels } from '../chat.js';
import { secrets, settings, type TrackerArea } from '../settings.js';
import {
  DEFAULT_DEPLOY_CONFIG,
  type DeployConfig,
  type DeployEnv,
  DeployClient,
  type LinkedPr,
  type PrInfo,
  atLeastVersion,
  compareVersions,
  isApproved,
  sameVersion,
} from './ado.js';
import {
  start,
  inspect,
  prReleaseTag,
  watch,
  merge,
  cancel,
  analyze,
  components,
  componentState,
  componentsForCommit,
  rememberComponent,
} from './parts/release.js';
import { draft, resolvePeople, holdAnnouncement, skipAnnouncement, sendAnnouncement, prepareAnnouncement, sendDue } from './parts/announcements.js';
import { advance, verify, gitHasTag, verifyDatadog, argoApp, checkDatadog, argocdLinks, poll } from './parts/progress.js';

export type DeployStatus = 'queued' | 'awaiting-approval' | 'ready-to-merge' | 'merged' | 'deployed' | 'failed' | 'cancelled';
export const ACTIVE: DeployStatus[] = ['queued', 'awaiting-approval', 'ready-to-merge', 'merged'];
/** How long after the merge the rollout is checked before giving up. */
export const VERIFY_WINDOW_MS = 60 * 60_000;
const POLL_MS = 30_000;
/** After the GitOps repository has the tag, Argo CD needs a few minutes before the git tag alone counts as rolled out. */
export const ROLLOUT_GRACE_MS = 5 * 60_000;
/** How often an unmerged release looks whether the environment already runs its tag (or a later one). */
export const SUPERSEDED_CHECK_MS = 5 * 60_000;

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

const toDeployment = (r: Row): Deployment => ({
  ...(JSON.parse(r.data) as Deployment),
  id: r.id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  status: r.status,
});

export const clean = (value: unknown, fallback: string, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) || fallback : fallback);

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
  const pending = contributors.length
    ? contributors.filter((c) => !c.approved).map((c) => c.name)
    : d.pr.reviewers.filter((r) => r.vote < 5).map((r) => r.name);
  return pending.length ? `Waiting for the approval of: ${pending.join(', ')}.` : 'The pull request has no reviewers yet.';
}

export const ANNOUNCE_DELAY_MS = 10_000;
/** The changelog job adds the contributors shortly after the PR is created; announce without them after this. */
export const CONTRIBUTORS_WAIT_MS = 5 * 60_000;

const ENV_LABEL: Record<DeployEnv, string> = { stg: 'stg', prd: 'prd' };
export const envName = (env: DeployEnv): string => (env === 'stg' ? 'staging' : 'production');

/** Tag a release to nv copies: dev's for staging, staging's for production. */
export const sourceTag = (state: ComponentState, env: DeployEnv): string | undefined => (env === 'stg' ? state.dev : state.stg);

/** When the rollout check started: the merge, or for a release watched after its merge, when watching began. */
export const rolloutStart = (d: Pick<Deployment, 'mergedAt' | 'updatedAt' | 'createdAt' | 'watched'>): number =>
  d.watched ? Math.max(d.mergedAt ?? 0, d.createdAt) : (d.mergedAt ?? d.updatedAt);

/** Sign-off members of the area (the default one when not given). */
export function signOffOf(areaName?: string): Person[] | undefined {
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
  return pr.contributors?.length
    ? pr.contributors.map((c) => ({ name: c.name, email: byName(c.name) }))
    : pr.reviewers.map((r) => ({ name: r.name, email: r.email }));
}

/** Title (app - env - version) and editable text of the announcement; `@Name` tags the person. Production also tags the sign-off members. */
export function releaseMessage(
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
    const running =
      current
        .map((s) => s.tag)
        .sort(compareVersions)
        .pop() ?? releaseTag;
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
  return {
    ok: per.length > 0 && per.every((p) => p.ok),
    detail: per.map((p) => p.detail).join('; '),
    versions: per.map(({ service, version }) => ({ service, version })),
  };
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
    detail: rejected
      ? `${rejected} reviewer${rejected > 1 ? 's' : ''} waiting or rejected`
      : `${approved} of ${people.length} ${pr.contributors.length ? 'contributors' : 'reviewers'} approved`,
  };
}

export function releaseDecision(
  env: DeployEnv,
  taskTag: string | undefined,
  state: Pick<ComponentState, 'dev' | 'stg' | 'prd'>,
): { kind: 'start' | 'wait' | 'already'; detail: string } {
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

  return {
    kind: 'start',
    detail: `release ${release}${taskTag && compareVersions(release, taskTag) > 0 ? ` (ahead of the task tag ${taskTag}: includes later changes)` : ''}`,
  };
}

export function normalizeDeployConfig(rest: Partial<DeployConfig>, current: DeployConfig): DeployConfig {
  // Saved before announcements went to team chat: the switch was called teamsAnnounce.
  const { teamsAnnounce, ...known } = rest as Partial<DeployConfig> & { teamsAnnounce?: boolean };
  const next: DeployConfig = {
    ...current,
    ...known,
    announce: known.announce ?? teamsAnnounce ?? current.announce,
    datadogEnv: { ...current.datadogEnv, ...rest.datadogEnv },
    argocdUrl: { ...current.argocdUrl, ...rest.argocdUrl },
  };
  for (const env of ['stg', 'prd'] as const) {
    const url = String(next.argocdUrl[env] ?? '')
      .trim()
      .replace(/\/+$/, '');
    if (url && !/^https:\/\//i.test(url)) {
      throw new Error('Argo CD URLs must start with https://');
    }
    next.argocdUrl[env] = url;
  }

  return next;
}

export class DeployService {
  private timer?: ReturnType<typeof setInterval>;
  polling = false;
  readonly supersededAt = new Map<string, number>();

  config(): DeployConfig {
    const saved = settings.get<Partial<DeployConfig> & { teamsAnnounce?: boolean }>('deploy.config', {});
    return {
      ...DEFAULT_DEPLOY_CONFIG,
      ...saved,
      announce: saved.announce ?? saved.teamsAnnounce ?? DEFAULT_DEPLOY_CONFIG.announce,
      datadogEnv: { ...DEFAULT_DEPLOY_CONFIG.datadogEnv, ...saved.datadogEnv },
      argocdUrl: {
        stg: saved.argocdUrl?.stg || DEFAULT_DEPLOY_CONFIG.argocdUrl.stg,
        prd: saved.argocdUrl?.prd || DEFAULT_DEPLOY_CONFIG.argocdUrl.prd,
      },
    };
  }

  configView(): DeployConfig & { argocdToken: { stg: boolean; prd: boolean }; announceChannels: string[] } {
    return {
      ...this.config(),
      argocdToken: { stg: secrets.has('deploy.argocdToken.stg'), prd: secrets.has('deploy.argocdToken.prd') },
      announceChannels: announcementChannels().map((c) => c.name),
    };
  }

  saveConfig(body: Partial<DeployConfig> & { argocdToken?: { stg?: string; prd?: string } }): ReturnType<DeployService['configView']> {
    const { argocdToken, ...rest } = body;
    const next = normalizeDeployConfig(rest, this.config());
    for (const env of ['stg', 'prd'] as const) {
      if (argocdToken?.[env] !== undefined) {
        secrets.set(`deploy.argocdToken.${env}`, argocdToken[env]);
      }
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
    return rememberComponent(this, repo, component);
  }

  componentState(component: string): Promise<ComponentState> {
    return componentState(this, component);
  }

  /**
   * GitOps components a merged commit ships, each with its release tag series; undefined when unknown.
   * A repository that builds several components (one `<component>-build.yaml` each) ships those whose trigger paths it changed.
   */
  componentsForCommit(repo: string, sha: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
    return componentsForCommit(this, repo, sha);
  }

  /** Argo CD application named after the service; `expected` picks its tag among the images (sidecars included). */
  argoApp(base: string, token: string, service: string, expected?: string): Promise<{ version: string; synced: boolean; healthy: boolean }> {
    return argoApp(this, base, token, service, expected);
  }

  /** Image tag check in Datadog logs for any environment (dev included); `trustGit` when the GitOps repository already has the tag. */
  checkDatadog(services: string[], releaseTag: string, ddEnv: string, trustGit = false): Promise<Rollout> {
    return checkDatadog(this, services, releaseTag, ddEnv, trustGit);
  }

  /** Components of the environment's release pipeline. */
  components(env: DeployEnv): Promise<string[]> {
    return components(this, env);
  }

  analyze(workItemId: number, env: DeployEnv): Promise<Analysis> {
    return analyze(this, workItemId, env);
  }

  list(limit = 50): Deployment[] {
    return all<Row>('SELECT * FROM deployments ORDER BY created_at DESC LIMIT ?', limit).map(toDeployment);
  }

  get(id: string): Deployment | undefined {
    const row = one<Row>('SELECT * FROM deployments WHERE id = ?', id);
    return row && toDeployment(row);
  }

  save(d: Deployment): Deployment {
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

  log(d: Deployment, text: string, level: DeployEvent['level'] = 'info'): void {
    d.events.push({ at: Date.now(), text, level });
  }

  start(input: {
    env: DeployEnv;
    component: string;
    workItemId?: number;
    workItemTitle?: string;
    taskTag?: string;
    repo?: string;
    remember?: boolean;
    area?: string;
  }): Promise<Deployment> {
    return start(this, input);
  }

  /** Reads the release behind a pipeline run or release pull request link, without tracking it yet. */
  inspect(url: string): Promise<WatchPreview> {
    return inspect(this, url);
  }

  /**
   * The tag a release pull request ships. Release branches are reused by every release candidate, so for a merged PR the
   * branch now may hold a later tag: read it at the commit the PR merged, then from the release number in its title.
   */
  prReleaseTag(pr: PrInfo, component: string, fallback?: string): Promise<string | undefined> {
    return prReleaseTag(this, pr, component, fallback);
  }

  /** Tracks a release someone else started, from the step it is at; the rest (approvals, merge, rollout) continues here. */
  watch(input: { url: string; workItemId?: number; workItemTitle?: string; area?: string }): Promise<{ deployment: Deployment; existing: boolean }> {
    return watch(this, input);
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
    return cancel(this, id);
  }

  merge(id: string, bypass: boolean): Promise<Deployment> {
    return merge(this, id, bypass);
  }

  /** The stored announcement, or a draft (with e-mails looked up so people can be tagged). */
  draft(d: Deployment): Promise<Announcement> {
    return draft(this, d);
  }

  resolvePeople(d: Deployment): Promise<Person[]> {
    return resolvePeople(this, d);
  }

  /** Edits the message; any edit stops the countdown so nothing is sent half-written. */
  holdAnnouncement(id: string, edit: { title?: string; text?: string }): Promise<Deployment> {
    return holdAnnouncement(this, id, edit);
  }

  skipAnnouncement(id: string): Deployment {
    return skipAnnouncement(this, id);
  }

  sendAnnouncement(id: string, edit: { title?: string; text?: string } = {}): Promise<Deployment> {
    return sendAnnouncement(this, id, edit);
  }

  /** Drafts the announcement once the PR lists its contributors, and sends it after a short countdown. */
  prepareAnnouncement(d: Deployment): Promise<void> {
    return prepareAnnouncement(this, d);
  }

  sendDue(id: string): Promise<void> {
    return sendDue(this, id);
  }

  notify(d: Deployment, kind: NotificationKind, what: string, body: string): void {
    notify({ kind, title: `${d.component} ${d.releaseTag} ${what}`, body, link: `/deployments/${d.id}`, tag: `deploy-${d.id}` });
  }

  getOrThrow(id: string): Deployment {
    const d = this.get(id);
    if (!d) {
      throw Object.assign(new Error('Deployment not found.'), { statusCode: 404 });
    }
    return d;
  }

  /** Moves a deployment one step forward from the live state of the pipeline, PR and cluster. */
  advance(d: Deployment): Promise<void> {
    return advance(this, d);
  }

  /** Argo CD application pages of the deployment's services (the Argo CD application is named after the service). */
  argocdLinks(d: Pick<Deployment, 'env' | 'services'>): { service: string; url: string }[] {
    return argocdLinks(this, d);
  }

  /** Checks the running version with Argo CD when configured, otherwise from Datadog logs (the GitOps repository backs quiet services). */
  verify(d: Pick<Deployment, 'env' | 'services' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<Rollout> {
    return verify(this, d);
  }

  /** The environment's the GitOps repository branch has the release tag or a later one, merged long enough ago for Argo CD to sync it. */
  gitHasTag(d: Pick<Deployment, 'env' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<boolean> {
    return gitHasTag(this, d);
  }

  verifyDatadog(d: Pick<Deployment, 'services' | 'releaseTag'>, env: string, trustGit = false): Promise<Rollout> {
    return verifyDatadog(this, d, env, trustGit);
  }

  private poll(): Promise<void> {
    return poll(this);
  }

  schedulePoll(delayMs: number): void {
    setTimeout(() => void this.poll(), delayMs).unref();
  }

  /**
   * The Teams webhook of Settings > Deployments is a team chat channel now (with the other apps it can post to), so a stored
   * URL moves there once, picking release announcements.
   */
  private moveWebhookToTeamChat(): void {
    const url = secrets.get('deploy.teamsWebhook');
    if (url) {
      adoptWebhook('Release announcements (moved from Deployments)', url, 'release');
      secrets.set('deploy.teamsWebhook', undefined);
    }
  }

  init(): void {
    this.moveWebhookToTeamChat();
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
