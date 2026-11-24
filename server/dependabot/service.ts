import { Cron } from 'croner';
import { isOpenState, refOf } from '../trackers/common.js';
import { trackerContext } from '../trackers/index.js';
import type { WorkItem } from '../trackers/types.js';
import { bus, notify } from '../events.js';
import { runs } from '../runs/manager.js';
import { ACTIVE, type Run } from '../runs/run.js';
import { type TrackerArea, type RepoConfig, defaults, settings } from '../settings.js';
import { githubToken } from '../signin/signin.js';
import { errorMessage } from '../util.js';

export interface DependabotConfig {
  enabled: boolean;
  /** Names of repositories from Settings > Repositories. */
  repos: string[];
  cron: string;
  area?: string;
}

export interface DependabotPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: string;
  /** The title already starts with a work item reference (AB#12, PROJ-12, #12). */
  linked: boolean;
}

interface DependabotState {
  lastCheckAt?: number;
  lastRunId?: string;
  lastError?: string;
  prs: DependabotPr[];
}

const CONFIG_KEY = 'dependabot';
const STATE_KEY = 'dependabot.state';
const DEFAULT_CONFIG: DependabotConfig = { enabled: true, repos: [], cron: '0 8 * * *' };
const DEPENDABOT_LOGIN = 'dependabot[bot]';
const LINKED = /^\s*(AB#\d+|[A-Z][A-Z0-9]+-\d+|#\d+)\b/;

export function githubSlug(url: string): { owner: string; repo: string } | undefined {
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : undefined;
}

export function dependabotPrs(repo: string, pulls: { number: number; title: string; html_url: string; created_at: string; user?: { login?: string } | null }[]): DependabotPr[] {
  return pulls
    .filter((p) => p.user?.login === DEPENDABOT_LOGIN)
    .map((p) => ({ repo, number: p.number, title: p.title, url: p.html_url, createdAt: p.created_at, linked: LINKED.test(p.title) }));
}

/** The sprint item titled "Monitoring" (exact title first, Tasks first, open ones first). */
export function findMonitoring(items: WorkItem[]): WorkItem | undefined {
  const rank = (w: WorkItem): number => (w.title.trim().toLowerCase() === 'monitoring' ? 0 : 4) + (/task/i.test(w.type) ? 0 : 2) + (isOpenState(w.state) ? 0 : 1);
  return items
    .filter((w) => !w.context && /monitoring/i.test(w.title) && w.state.toLowerCase() !== 'removed')
    .sort((a, b) => rank(a) - rank(b))[0];
}

export function dependabotPrompt(area: TrackerArea, sprint: { name: string; path?: string }, monitoring: WorkItem, prs: DependabotPr[]): string {
  return [
    'Link each open Dependabot pull request below to its own new task of the active sprint. Everything you need is below: do not search for other work items or pull requests.',
    '',
    `Work tracker: ${trackerContext(area)}. Use the \`tracker\` MCP server for work items.`,
    `Active sprint: ${sprint.name}${sprint.path ? ` (iteration path "${sprint.path}")` : ''}.`,
    `Monitoring work item: ${refOf(monitoring)} "${monitoring.title}" (${monitoring.type}, ${monitoring.url}).`,
    '',
    'For each pull request below, one after the other:',
    `1. With the \`tracker\` MCP server, create a Task as a child of ${refOf(monitoring)}, titled exactly like the pull request, in the same sprint${monitoring.iterationPath ? ` (iteration path "${monitoring.iterationPath}")` : ''}. In its description put the repository, the pull request number and its link.`,
    `2. Prefix the pull request title with the new task's reference (${area.provider === 'azure-devops' ? '`AB#<id>`' : area.provider === 'github' || area.provider === 'gitlab' ? '`#<number>`' : 'its key, such as `PROJ-12`'}) and a space (keep the rest of the title unchanged). Use the GitHub MCP server, or \`gh pr edit <number> --repo <owner/repo> --title "..."\`.`,
    'When all are done, call `report_status` with each pull request and the id of its task.',
    '',
    'Pull requests (open, opened by dependabot[bot]):',
    ...prs.map((p) => `- ${p.repo} #${p.number}: ${p.title} (${p.url})`),
  ].join('\n');
}

/** Same area as the Work items view: the chosen one, else the active one, else the first. */
function resolveArea(name?: string): TrackerArea {
  const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas);
  const chosen = areas.find((a) => a.name === name) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
  if (!chosen) {
    throw new Error('No Azure DevOps area configured. Add one in Settings.');
  }
  return chosen;
}

async function openPulls(owner: string, repo: string): Promise<Parameters<typeof dependabotPrs>[1]> {
  const token = githubToken();
  if (!token) {
    throw new Error('Sign in to GitHub on the Sign-ins page first.');
  }
  const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orrery' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status} on ${owner}/${repo}: ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as Parameters<typeof dependabotPrs>[1];
}

/** Once a day: finds the Dependabot pull requests of the selected repositories and starts a run linking them to a sprint task. */
export class DependabotService {
  private job?: Cron;

  init(): void {
    this.schedule();
  }

  shutdown(): void {
    this.job?.stop();
    this.job = undefined;
  }

  config(): DependabotConfig {
    return { ...DEFAULT_CONFIG, ...settings.get<Partial<DependabotConfig>>(CONFIG_KEY, {}) };
  }

  private state(): DependabotState {
    return settings.get<DependabotState>(STATE_KEY, { prs: [] });
  }

  private setState(patch: Partial<DependabotState>): void {
    settings.set(STATE_KEY, { ...this.state(), ...patch });
    bus.publish('dependabot', {});
  }

  view() {
    const config = this.config();
    const state = this.state();
    const run = state.lastRunId ? runs.get(state.lastRunId) : undefined;
    const running = !!run && ACTIVE.includes(run.status);
    const pending = state.prs.filter((p) => !p.linked).length;
    const runFailed = !!run && ['failed', 'stopped', 'needsInput'].includes(run.status);
    return {
      config,
      repos: settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => ({ name: r.name, url: r.url, github: !!githubSlug(r.url) })),
      areas: settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map((a) => a.name),
      lastCheckAt: state.lastCheckAt,
      lastError: state.lastError,
      lastRun: run ? { id: run.id, status: run.status, summary: run.meta.summary } : undefined,
      prs: state.prs,
      nextRunAt: this.job?.nextRun()?.getTime(),
      running,
      working: running && run?.status !== 'needsInput',
      pending,
      attention: !!state.lastError || (!!run && !running && runFailed) || run?.status === 'needsInput',
    };
  }

  saveConfig(input: Partial<DependabotConfig>): ReturnType<DependabotService['view']> {
    const cron = input.cron?.trim() || DEFAULT_CONFIG.cron;
    try {
      new Cron(cron, { paused: true }).stop();
    } catch (e) {
      throw new Error(`Invalid cron expression: ${errorMessage(e)}`);
    }
    const known = new Set(settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => r.name));
    settings.set(CONFIG_KEY, {
      enabled: input.enabled ?? true,
      repos: [...new Set((input.repos ?? []).filter((r) => known.has(r)))],
      cron,
      area: input.area || undefined,
    } satisfies DependabotConfig);
    this.schedule();
    bus.publish('dependabot', {});
    return this.view();
  }

  private schedule(): void {
    this.shutdown();
    const c = this.config();
    if (c.enabled && c.repos.length) {
      this.job = new Cron(c.cron, { protect: true }, () => void this.check(true).catch(() => undefined));
    }
  }

  /** Lists the Dependabot pull requests; with `start`, starts a run for the ones not linked to a work item yet. */
  async check(start: boolean): Promise<Run | undefined> {
    const c = this.config();
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos).filter((r) => c.repos.includes(r.name));
    const prs: DependabotPr[] = [];
    const errors: string[] = [];
    for (const r of repos) {
      const slug = githubSlug(r.url);
      if (!slug) {
        errors.push(`${r.name} is not a GitHub repository.`);
        continue;
      }
      try {
        prs.push(...dependabotPrs(`${slug.owner}/${slug.repo}`, await openPulls(slug.owner, slug.repo)));
      } catch (e) {
        errors.push(errorMessage(e));
      }
    }
    this.setState({ lastCheckAt: Date.now(), prs, lastError: errors.join('\n') || undefined });
    const pending = prs.filter((p) => !p.linked);
    if (!start || pending.length === 0) {
      return undefined;
    }
    const last = this.state().lastRunId;
    const active = last ? runs.get(last) : undefined;
    if (active && ACTIVE.includes(active.status)) {
      return active;
    }
    let prompt: string;
    try {
      const area = resolveArea(c.area);
      const snapshot = await runs.loadWorkItems(area, 'sprint');
      if (!snapshot.iteration) {
        throw new Error(`No active sprint for team ${area.team}.`);
      }
      const monitoring = findMonitoring(snapshot.items);
      if (!monitoring) {
        throw new Error(`No "Monitoring" work item in the active sprint ${snapshot.iteration.name} of team ${area.team}.`);
      }
      prompt = dependabotPrompt(area, snapshot.iteration, monitoring, pending);
    } catch (e) {
      this.setState({ lastError: errorMessage(e) });
      throw e;
    }
    const run = runs.startAutomation(
      { id: 'dependabot', name: 'Dependabot', prompt, servers: [], writePolicy: 'allow', timeoutMinutes: 30 },
      undefined,
      async (finished) => this.onRunEnd(finished),
    );
    this.setState({ lastRunId: run.id });
    return run;
  }

  private async onRunEnd(run: Run): Promise<void> {
    await this.check(false).catch(() => undefined);
    const left = this.state().prs.filter((p) => !p.linked).length;
    const ok = run.status === 'done' && left === 0;
    notify({
      kind: 'dependabot',
      title: ok ? 'Dependabot pull requests linked' : 'Dependabot needs attention',
      body: ok ? (run.meta.summary ?? 'A task was created for each pull request and the pull requests renamed.') : `Run ${run.status}; ${left} pull request(s) still without a work item reference.`,
      link: '/dependabot',
      tag: `dependabot-${run.id}`,
    });
    bus.publish('dependabot', {});
  }
}

export const dependabot = new DependabotService();
