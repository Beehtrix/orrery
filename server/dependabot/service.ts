import { Cron } from 'croner';
import { escapeHtml, isOpenState, refOf } from '../trackers/common.js';
import { trackerFor } from '../trackers/index.js';
import type { FieldUpdate, WorkItem } from '../trackers/types.js';
import { bus, notify } from '../events.js';
import { runs } from '../runs/manager.js';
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

export interface DependabotLink {
  repo: string;
  number: number;
  /** Reference of the task: AB#12, PROJ-12, #12. */
  task: string;
  /** False when the sprint already had the task of this pull request. */
  created: boolean;
}

interface DependabotState {
  lastCheckAt?: number;
  lastLinkAt?: number;
  lastLinks?: DependabotLink[];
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

/** The sprint task already created for this pull request (its description links the pull request). */
export function existingTask(items: WorkItem[], pr: DependabotPr): WorkItem | undefined {
  const link = new RegExp(`${pr.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`, 'i');
  return items.find((w) => !w.context && /task|issue/i.test(w.type) && w.state.toLowerCase() !== 'removed' && link.test(w.description ?? ''));
}

export function taskFields(area: TrackerArea, sprint: { path?: string }, monitoring: WorkItem, pr: DependabotPr): FieldUpdate {
  const fields: FieldUpdate = {
    title: pr.title,
    description: `<p>Dependabot pull request <a href="${escapeHtml(pr.url)}">${escapeHtml(pr.repo)} #${pr.number}</a></p>`,
  };
  const areaPath = monitoring.areaPath ?? area.areaPath;
  if (areaPath) {
    fields.areaPath = areaPath;
  }
  const iteration = sprint.path ?? monitoring.iterationPath;
  if (iteration) {
    fields.iterationPath = iteration;
  }
  return fields;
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
    throw new Error('Sign in to GitHub in Settings > Accounts first.');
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

async function renamePull(repo: string, number: number, title: string): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${repo.split('/').map(encodeURIComponent).join('/')}/pulls/${number}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${githubToken()}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'orrery', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${res.status} renaming ${repo}#${number}: ${(await res.text()).slice(0, 200)}`);
  }
}

/** Once a day: creates one task per open Dependabot pull request of the selected repositories, under the Monitoring item of the active sprint. */
export class DependabotService {
  private job?: Cron;
  private linking = false;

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
    const pending = state.prs.filter((p) => !p.linked).length;
    return {
      config,
      repos: settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => ({ name: r.name, url: r.url, github: !!githubSlug(r.url) })),
      areas: settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map((a) => a.name),
      lastCheckAt: state.lastCheckAt,
      lastError: state.lastError,
      lastLinkAt: state.lastLinkAt,
      lastLinks: state.lastLinks ?? [],
      prs: state.prs,
      nextRunAt: this.job?.nextRun()?.getTime(),
      running: this.linking,
      working: this.linking,
      pending,
      attention: !!state.lastError,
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

  /** Lists the Dependabot pull requests; with `start`, links the ones without a work item reference to a task of the active sprint. */
  async check(start: boolean): Promise<void> {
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
    if (!start || pending.length === 0 || this.linking) {
      return;
    }
    this.linking = true;
    bus.publish('dependabot', {});
    const links: DependabotLink[] = [];
    const failures: string[] = [];
    try {
      const area = resolveArea(c.area);
      // Same sprint as the Work items menu: the team's current iteration.
      const snapshot = await runs.loadWorkItems(area, 'sprint');
      if (!snapshot.iteration) {
        throw new Error(`No active sprint for team ${area.team}.`);
      }
      const monitoring = findMonitoring(snapshot.items);
      if (!monitoring) {
        throw new Error(`No "Monitoring" work item in the active sprint ${snapshot.iteration.name} of team ${area.team}.`);
      }
      const tracker = trackerFor(area);
      for (const pr of pending) {
        try {
          const known = existingTask(snapshot.items, pr);
          const id = known?.id ?? (await tracker.createChild(monitoring, 'Task', taskFields(area, snapshot.iteration, monitoring, pr)));
          const task = refOf(known ?? (await tracker.item(id)) ?? { id });
          links.push({ repo: pr.repo, number: pr.number, task, created: !known });
          await renamePull(pr.repo, pr.number, `${task} ${pr.title}`);
          pr.title = `${task} ${pr.title}`;
          pr.linked = true;
        } catch (e) {
          failures.push(errorMessage(e));
        }
      }
    } catch (e) {
      failures.push(errorMessage(e));
    } finally {
      this.linking = false;
    }
    this.setState({ prs, lastLinkAt: Date.now(), lastLinks: links, lastError: [...errors, ...failures].join('\n') || undefined });
    const left = prs.filter((p) => !p.linked).length;
    notify({
      kind: 'dependabot',
      title: left === 0 ? 'Dependabot pull requests linked' : 'Dependabot needs attention',
      body: left === 0 ? links.map((l) => `${l.repo}#${l.number} -> ${l.task}`).join('\n') : `${left} pull request(s) still without a work item reference: ${failures.join(' ')}`,
      link: '/dependabot',
      tag: `dependabot-${Date.now()}`,
    });
    if (failures.length) {
      throw new Error(failures.join('\n'));
    }
  }
}

export const dependabot = new DependabotService();
