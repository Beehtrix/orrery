import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { githubSlug } from '../dependabot/service.js';
import { bus, notify } from '../events.js';
import { fromHostPath, toHostPath } from '../git.js';
import { settings } from '../settings.js';
import { githubToken } from '../signin/signin.js';
import { errorMessage, execText } from '../util.js';

export const UPDATE_BRANCH = 'main';
const CHECK_INTERVAL_MS = 5 * 60_000;
const JOB_POLL_MS = 3_000;
const JOB_TIMEOUT_MS = 60 * 60_000;
const MAX_COMMITS = 30;
const LOG_TAIL = 40;
// Per container: the dev container shares the database but runs other code and must not take over the job.
const STATE_KEY = `update.state.${config.containerName}`;
export const HELPER_NAME = 'orrery-updater';
/** Official Docker CLI image: ships the compose and buildx plugins the rebuild needs. */
const HELPER_IMAGE = process.env.ORRERY_UPDATER_IMAGE ?? 'docker:cli';
const DOCKER_SOCKET = '/var/run/docker.sock';
const MCP_IMPORT = '/import/mcp-config.json';
const NUGET_IMPORT = '/import/NuGet.Config';
const MCP_SUFFIX = '/.copilot/mcp-config.json';
/** Compose variables of docker-compose.yml taken as-is from the running container. */
const PASSTHROUGH_ENV = ['HOST_WORKSPACE_PATH', 'TZ', 'ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS'];

export interface UpdateCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  url: string;
}

export type UpdatePhase = 'pulling' | 'building' | 'done' | 'failed';

export interface UpdateJob {
  from: string;
  to?: string;
  phase: UpdatePhase;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  log?: string;
}

interface UpdateState {
  checkedAt?: number;
  /** Newest commit of main at the last check; the notification is sent once per value. */
  latest?: string;
  behind?: number;
  commits?: UpdateCommit[];
  compareUrl?: string;
  error?: string;
  notified?: string;
  job?: UpdateJob;
}

export interface SelfContainer {
  project?: string;
  service?: string;
  workingDir?: string;
  configFiles: string[];
  mounts: { source: string; destination: string }[];
  env: Record<string, string>;
  hostPort?: string;
  groupAdd: string[];
}

export interface InspectJson {
  Config?: { Labels?: Record<string, string> | null; Env?: string[] | null };
  Mounts?: { Source?: string; Destination?: string }[] | null;
  HostConfig?: { PortBindings?: Record<string, { HostPort?: string }[] | null> | null; GroupAdd?: string[] | null };
}

export function parseInspect(raw: InspectJson, port = config.port): SelfContainer {
  const labels = raw.Config?.Labels ?? {};
  const env = Object.fromEntries(
    (raw.Config?.Env ?? []).map((e) => {
      const i = e.indexOf('=');
      return [e.slice(0, i), e.slice(i + 1)];
    }),
  );
  return {
    project: labels['com.docker.compose.project'],
    service: labels['com.docker.compose.service'],
    workingDir: labels['com.docker.compose.project.working_dir'],
    configFiles: (labels['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean),
    mounts: (raw.Mounts ?? []).filter((m) => m.Source && m.Destination).map((m) => ({ source: m.Source!, destination: m.Destination! })),
    env,
    hostPort: raw.HostConfig?.PortBindings?.[`${port}/tcp`]?.[0]?.HostPort || undefined,
    groupAdd: raw.HostConfig?.GroupAdd ?? [],
  };
}

/** Container path of a compose label path: a Windows path of the host workspace, or a container path written by a previous in-app update. */
export function toContainerPath(p: string): string | undefined {
  const ws = config.hostWorkspace;
  if (ws && (p === ws.dir || p.startsWith(`${ws.dir}/`))) {
    return p;
  }
  return fromHostPath(p);
}

const mountSource = (self: SelfContainer, destination: string): string | undefined => self.mounts.find((m) => m.destination === destination)?.source;

/**
 * Variables for `docker compose` run from the Linux helper container.
 * Bind sources must be Docker Desktop VM paths there (a Windows path would be read as relative), so they come from the current mounts.
 */
export function composeEnv(self: SelfContainer, sha: string): Record<string, string> {
  const env: Record<string, string> = { GIT_SHA: sha };
  if (self.project) {
    env.COMPOSE_PROJECT_NAME = self.project;
  }
  for (const key of PASSTHROUGH_ENV) {
    if (self.env[key] !== undefined) {
      env[key] = self.env[key];
    }
  }
  const workspace = mountSource(self, config.hostWorkspace?.dir ?? '/host');
  if (workspace) {
    env.HOST_WORKSPACE_MOUNT = workspace;
  }
  const mcp = mountSource(self, MCP_IMPORT);
  if (mcp?.endsWith(MCP_SUFFIX)) {
    env.USERPROFILE = mcp.slice(0, -MCP_SUFFIX.length);
  }
  const nuget = mountSource(self, NUGET_IMPORT);
  if (nuget) {
    env.NUGET_CONFIG_PATH = nuget;
  }
  if (self.hostPort) {
    env.HOST_PORT = self.hostPort;
  }
  if (self.groupAdd[0]) {
    env.DOCKER_SOCKET_GID = self.groupAdd[0];
  }
  return env;
}

/** `docker run` arguments of the detached helper that rebuilds and recreates this container; it outlives the app it replaces. */
export function helperRunArgs(self: SelfContainer, cloneDir: string, composeFiles: string[], sha: string, image = HELPER_IMAGE): string[] {
  const workspaceDir = config.hostWorkspace?.dir ?? '/host';
  const workspace = mountSource(self, workspaceDir);
  if (!workspace) {
    throw new Error(`The host folder is not mounted at ${workspaceDir}.`);
  }
  return [
    'run',
    '-d',
    '--name',
    HELPER_NAME,
    '--label',
    'orrery.updater=1',
    '-v',
    `${workspace}:${workspaceDir}`,
    '-v',
    `${mountSource(self, DOCKER_SOCKET) ?? DOCKER_SOCKET}:${DOCKER_SOCKET}`,
    '-w',
    cloneDir,
    ...Object.entries(composeEnv(self, sha)).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    image,
    'docker',
    'compose',
    ...composeFiles.flatMap((f) => ['-f', f]),
    'up',
    '-d',
    '--build',
    ...(self.service ? [self.service] : []),
  ];
}

export interface CompareJson {
  status: string;
  ahead_by: number;
  html_url: string;
  commits: { sha: string; html_url: string; commit: { message: string; author?: { name?: string; date?: string } | null } }[];
}

/** Commits of main missing from the running build, newest first. */
export function compareResult(json: CompareJson): Required<Pick<UpdateState, 'behind' | 'commits' | 'compareUrl'>> & Pick<UpdateState, 'latest'> {
  const commits = json.commits
    .slice(-MAX_COMMITS)
    .reverse()
    .map((c) => ({
      sha: c.sha,
      message: c.commit.message.split('\n')[0],
      author: c.commit.author?.name ?? '',
      date: c.commit.author?.date ?? '',
      url: c.html_url,
    }));
  return { behind: json.ahead_by, commits, compareUrl: json.html_url, latest: commits[0]?.sha };
}

async function run(command: string, args: string[], cwd?: string, timeoutMs = 120_000): Promise<string> {
  const r = await execText(command, args, { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.code !== 0) {
    throw new Error(`${command} ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(-1500)}`);
  }
  return r.stdout.trim();
}

const git = (dir: string, ...args: string[]): Promise<string> => run('git', args, dir);
const short = (sha?: string): string => sha?.slice(0, 7) ?? '';
const removeHelper = (): Promise<unknown> => execText('docker', ['rm', '-f', HELPER_NAME], { timeoutMs: 30_000 });

/** Watches the app's own repository and rebuilds the container from the latest main on demand. */
export class UpdateService {
  private timer?: NodeJS.Timeout;
  private poller?: NodeJS.Timeout;
  private self?: Promise<SelfContainer | undefined>;
  private applying = false;
  private polling = false;

  init(): void {
    this.resumeJob();
    void this.check().catch(() => undefined);
    this.timer = setInterval(() => void this.check().catch(() => undefined), CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  shutdown(): void {
    clearInterval(this.timer);
    clearInterval(this.poller);
    this.timer = this.poller = undefined;
  }

  private state(): UpdateState {
    return settings.get<UpdateState>(STATE_KEY, {});
  }

  private setState(patch: Partial<UpdateState>): void {
    settings.set(STATE_KEY, { ...this.state(), ...patch });
    bus.publish('update', {});
  }

  private setJob(patch: Partial<UpdateJob>): void {
    const job = this.state().job;
    if (job) {
      this.setState({ job: { ...job, ...patch } });
    }
  }

  private inspectSelf(): Promise<SelfContainer | undefined> {
    this.self ??= (async () => {
      if (!config.inContainer) {
        return undefined;
      }
      for (const name of [config.containerName, hostname()]) {
        const r = await execText('docker', ['inspect', name], { timeoutMs: 15_000 });
        if (r.code === 0) {
          return parseInspect((JSON.parse(r.stdout) as InspectJson[])[0]);
        }
      }
      return undefined;
    })().catch(() => undefined);
    return this.self;
  }

  /** The app's own clone: the compose project folder in the container, the app folder otherwise. */
  private async cloneDir(): Promise<string | undefined> {
    if (!config.inContainer) {
      return config.appRoot;
    }
    const self = await this.inspectSelf();
    return self?.workingDir ? toContainerPath(self.workingDir) : undefined;
  }

  private async repo(dir: string): Promise<{ owner: string; repo: string } | undefined> {
    const override = process.env.ORRERY_UPDATE_REPO;
    return githubSlug(override ? `https://github.com/${override}` : await git(dir, 'remote', 'get-url', 'origin').catch(() => ''));
  }

  /** Commit the running code was built from (stamped from .git at build time); builds without one fall back to the clone's HEAD. */
  private async current(dir?: string): Promise<{ sha?: string; source: 'image' | 'clone' }> {
    const stamped = (await readFile(path.join(config.appRoot, 'revision'), 'utf8').catch(() => process.env.ORRERY_COMMIT ?? '')).trim();
    if (stamped) {
      return { sha: stamped, source: 'image' };
    }
    return { sha: dir ? await git(dir, 'rev-parse', 'HEAD').catch(() => undefined) : undefined, source: 'clone' };
  }

  /** Why "Update & rebuild" cannot run here, or undefined when it can. */
  private async blocker(dir: string | undefined): Promise<string | undefined> {
    if (!config.inContainer) {
      return 'The app runs outside Docker: pull main and restart it yourself.';
    }
    if (process.env.NODE_ENV === 'development') {
      return 'This is the dev container: its sources are mounted, pull main in VS Code instead.';
    }
    const job = this.state().job;
    if (job?.phase === 'pulling' || job?.phase === 'building') {
      return 'An update is already running.';
    }
    const self = await this.inspectSelf();
    if (!self) {
      return 'The app cannot reach Docker (is /var/run/docker.sock mounted?).';
    }
    if (!self.project || !self.workingDir || !self.configFiles.length) {
      return 'The container was not started with docker compose; run `docker compose up -d --build` from the repository.';
    }
    if (!dir || self.configFiles.some((f) => !toContainerPath(f))) {
      return `The repository folder ${self.workingDir} is not inside the mounted host folder (${config.hostWorkspace?.hostPath ?? 'none'}).`;
    }
    const where = toHostPath(dir) ?? dir;
    const branch = await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '');
    if (branch !== UPDATE_BRANCH) {
      return `The clone at ${where} is on "${branch || 'unknown'}", not ${UPDATE_BRANCH}. Switch it to ${UPDATE_BRANCH} to update from here.`;
    }
    if (await git(dir, 'status', '--porcelain', '--untracked-files=no').catch(() => 'unknown')) {
      return `The clone at ${where} has uncommitted changes. Commit or stash them first.`;
    }
    return undefined;
  }

  async view() {
    const dir = await this.cloneDir();
    const state = this.state();
    const current = await this.current(dir);
    const behind = state.behind ?? 0;
    const slug = dir ? await this.repo(dir) : undefined;
    return {
      branch: UPDATE_BRANCH,
      repo: slug ? `${slug.owner}/${slug.repo}` : undefined,
      clone: dir ? (toHostPath(dir) ?? dir) : undefined,
      current: { sha: current.sha, short: short(current.sha), source: current.source },
      checkedAt: state.checkedAt,
      error: state.error,
      available: behind > 0,
      behind,
      latest: state.latest,
      commits: behind > 0 ? (state.commits ?? []) : [],
      compareUrl: state.compareUrl,
      blocker: behind > 0 || state.job ? await this.blocker(dir) : undefined,
      job: state.job,
    };
  }

  /** Compares the running commit with main on GitHub. */
  async check(): Promise<void> {
    try {
      const dir = await this.cloneDir();
      const slug = dir ? await this.repo(dir) : undefined;
      if (!slug) {
        throw new Error('Cannot find the GitHub repository of the app (no clone with a GitHub origin; set ORRERY_UPDATE_REPO=owner/repo).');
      }
      const { sha } = await this.current(dir);
      if (!sha) {
        throw new Error('Unknown running commit: rebuild the image once with GIT_SHA set (the in-app update does it).');
      }
      const token = githubToken();
      const res = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/compare/${sha}...${UPDATE_BRANCH}?per_page=100`,
        {
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'orrery',
          },
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (res.status === 404) {
        throw new Error(
          token
            ? `Commit ${short(sha)} or ${slug.owner}/${slug.repo} is not on GitHub (local, unpushed build?).`
            : 'Sign in to GitHub in Settings > Accounts to check for updates.',
        );
      }
      if (!res.ok) {
        throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      this.setState({ ...compareResult((await res.json()) as CompareJson), checkedAt: Date.now(), error: undefined });
      this.notifyAvailable();
    } catch (e) {
      this.setState({ checkedAt: Date.now(), error: errorMessage(e) });
      throw e;
    }
  }

  private notifyAvailable(): void {
    const state = this.state();
    if (!state.behind || !state.latest || state.notified === state.latest) {
      return;
    }
    notify({
      kind: 'update',
      title: 'Orrery update available',
      body: `${state.behind} new commit(s) on ${UPDATE_BRANCH}: ${state.commits?.[0]?.message ?? ''}`,
      link: '',
      tag: `update-${state.latest}`,
    });
    this.setState({ notified: state.latest });
  }

  /** Fast-forwards the clone to main, then starts the helper that rebuilds and recreates this container. */
  async apply(): Promise<void> {
    if (this.applying) {
      throw new Error('An update is already running.');
    }
    this.applying = true;
    try {
      await this.startUpdate();
    } finally {
      this.applying = false;
    }
  }

  private async startUpdate(): Promise<void> {
    const dir = await this.cloneDir();
    const reason = await this.blocker(dir);
    const self = await this.inspectSelf();
    if (reason || !dir || !self) {
      throw new Error(reason ?? 'No clone of the app found.');
    }
    const { sha: from } = await this.current(dir);
    this.setState({ job: { from: from ?? '', phase: 'pulling', startedAt: Date.now() } });
    try {
      const slug = await this.repo(dir);
      if (!slug) {
        throw new Error('The clone has no GitHub origin.');
      }
      // HTTPS so the app's GitHub sign-in is used: the clone's own remote may be SSH, and the container has no SSH key.
      await run(
        'git',
        ['fetch', `https://github.com/${slug.owner}/${slug.repo}.git`, `+refs/heads/${UPDATE_BRANCH}:refs/remotes/origin/${UPDATE_BRANCH}`],
        dir,
        300_000,
      );
      await git(dir, 'merge', '--ff-only', `origin/${UPDATE_BRANCH}`);
      const to = await git(dir, 'rev-parse', 'HEAD');
      this.setJob({ to, phase: 'building', log: `Pulled ${short(from)}..${short(to)}. Starting the rebuild...` });
      await removeHelper();
      await run(
        'docker',
        helperRunArgs(
          self,
          dir,
          self.configFiles.map((f) => toContainerPath(f)!),
          to,
        ),
        undefined,
        600_000,
      );
      this.watchJob();
    } catch (e) {
      this.fail(errorMessage(e));
      throw e;
    }
  }

  private fail(error: string, log?: string): void {
    this.setJob({ phase: 'failed', finishedAt: Date.now(), error, ...(log ? { log } : {}) });
    notify({ kind: 'update', title: 'Orrery update failed', body: error, link: '', tag: `update-failed-${Date.now()}` });
  }

  /** After a restart: the new process reports the outcome of the rebuild that replaced the old one. */
  private resumeJob(): void {
    const job = this.state().job;
    if (job?.phase === 'building') {
      this.watchJob();
    } else if (job?.phase === 'pulling') {
      this.fail('The app restarted while pulling; nothing was rebuilt.');
    }
  }

  private watchJob(): void {
    clearInterval(this.poller);
    this.poller = setInterval(() => void this.pollJobOnce(), JOB_POLL_MS);
    this.poller.unref();
    void this.pollJobOnce();
  }

  private async pollJobOnce(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      await this.pollJob();
    } catch {
      // Docker briefly unreachable; the next tick retries.
    } finally {
      this.polling = false;
    }
  }

  private async pollJob(): Promise<void> {
    const job = this.state().job;
    if (job?.phase !== 'building') {
      clearInterval(this.poller);
      return;
    }
    const inspect = await execText('docker', ['inspect', HELPER_NAME, '--format', '{{.State.Status}} {{.State.ExitCode}}'], { timeoutMs: 15_000 });
    const logs = await execText('docker', ['logs', '--tail', String(LOG_TAIL), HELPER_NAME], { timeoutMs: 15_000 });
    const log = logs.code === 0 ? `${logs.stdout}${logs.stderr}`.trim() || job.log : job.log;
    const [status, exitCode] = inspect.stdout.trim().split(' ');
    const helperGone = inspect.code !== 0;
    if (!helperGone && status !== 'exited' && status !== 'dead') {
      if (Date.now() - job.startedAt > JOB_TIMEOUT_MS) {
        await removeHelper();
        this.fail('The rebuild took more than an hour and was stopped.', log);
      } else if (log !== job.log) {
        this.setJob({ log });
      }
      return;
    }
    clearInterval(this.poller);
    await removeHelper();
    if (!helperGone && exitCode !== '0') {
      this.fail(`docker compose exited with code ${exitCode}.`, log);
      return;
    }
    const { sha } = await this.current();
    if (sha !== job.to) {
      // Compose stops this container before it exits, so a process still on the old commit means it was not recreated.
      this.fail(`The rebuild finished but the app still runs ${short(sha) || 'an unknown commit'} instead of ${short(job.to)}.`, log);
      return;
    }
    this.setState({ job: { ...job, phase: 'done', finishedAt: Date.now(), log }, behind: 0, commits: [], latest: sha });
    notify({ kind: 'update', title: 'Orrery updated', body: `Now running ${short(sha)} from ${UPDATE_BRANCH}.`, link: '', tag: `update-done-${sha}` });
    void this.check().catch(() => undefined);
  }

  /** Hides the result of the last update. */
  dismissJob(): void {
    const job = this.state().job;
    if (job && job.phase !== 'pulling' && job.phase !== 'building') {
      this.setState({ job: undefined });
    }
  }
}

export const updates = new UpdateService();
