import { isProcessTask } from '../trackers/estimate.js';
import { isOpenState } from '../trackers/common.js';
import { bus } from '../events.js';
import { errorMessage } from '../util.js';
import { type DeployEnv, type LinkedPr, atLeastVersion, compareVersions, guessComponents } from './ado.js';
import { type ComponentState, deployments } from './service.js';

export interface ReleaseStatus {
  checkedAt: number;
  /** Merged pull requests of the item (or of its tasks), and how many still have no release tag. */
  merged: number;
  untagged: number;
  /** Newest master release tag per repository that contains the item's merged work. */
  releases: { repo: string; tag: string; stg: boolean; prd: boolean }[];
  /** Every tagged repository is released in the environment. */
  stg: boolean;
  prd: boolean;
  /** Why the item blinks: released, but its deploy subtask is not closed. */
  blink?: string;
}

interface DeployTask {
  id: number;
  title: string;
  state: string;
}

/** The environment a "Deploy to stg" / "Deploy to prd" process task is for. */
export function deployTaskEnv(title: string): DeployEnv | undefined {
  if (!/^\s*deploy\b/i.test(title)) {
    return undefined;
  }
  const stg = /\b(stg|staging|stage)\b/i.test(title);
  const prd = /\b(prd|prod|production)\b/i.test(title);

  return stg === prd ? undefined : stg ? 'stg' : 'prd';
}

const ENV_NAME: Record<DeployEnv, string> = { stg: 'staging', prd: 'production' };

/** Title of the process task that tracks a release, as the team's stories get them ("Deploy to stg"). */
export const deployTaskTitle = (env: DeployEnv): string => `Deploy to ${env}`;

/** The story's task for releasing to `env`: an open one first, else the most recent closed one. */
export function findDeployTask<T extends DeployTask>(children: T[], env: DeployEnv): T | undefined {
  const matching = children.filter((t) => deployTaskEnv(t.title) === env);
  return matching.find((t) => isOpenState(t.state)) ?? matching.sort((a, b) => b.id - a.id)[0];
}

export function evaluateRelease(input: {
  prs: Pick<LinkedPr, 'repo' | 'merged' | 'tag'>[];
  /** GitOps components a repository ships. */
  components: (repo: string) => string[];
  states: Record<string, Pick<ComponentState, 'stg' | 'prd'>>;
  deployTasks: DeployTask[];
  now?: number;
}): ReleaseStatus {
  const merged = input.prs.filter((p) => p.merged);
  const newest = new Map<string, string>();
  for (const p of merged.filter((m) => m.tag)) {
    const known = newest.get(p.repo);
    if (!known || compareVersions(p.tag!, known) > 0) {
      newest.set(p.repo, p.tag!);
    }
  }
  const inEnv = (repo: string, tag: string, env: DeployEnv): boolean => input.components(repo).some((c) => atLeastVersion(input.states[c]?.[env], tag));
  const releases = [...newest].map(([repo, tag]) => ({ repo, tag, stg: inEnv(repo, tag, 'stg'), prd: inEnv(repo, tag, 'prd') }));
  const status: ReleaseStatus = {
    checkedAt: input.now ?? Date.now(),
    merged: merged.length,
    untagged: merged.filter((m) => !m.tag).length,
    releases,
    stg: releases.length > 0 && releases.every((r) => r.stg),
    prd: releases.length > 0 && releases.every((r) => r.prd),
  };
  const tags = releases.map((r) => r.tag).join(', ');
  const lines: string[] = [];
  for (const env of ['stg', 'prd'] as const) {
    const open = input.deployTasks.find((t) => deployTaskEnv(t.title) === env && isOpenState(t.state));
    if (status[env] && open) {
      lines.push(`Already released in ${ENV_NAME[env]} (${tags}) but the subtask "${open.title}" (#${open.id}, ${open.state}) is not closed.`);
    }
  }
  status.blink = lines.join('\n') || undefined;

  return status;
}

const FRESH_MS = 10 * 60_000;
/** Once released in production with nothing left to close, little changes. */
const SETTLED_MS = 6 * 60 * 60_000;
const PRS_MS = 10 * 60_000;
const STATE_MS = 2 * 60_000;
const MAX_IDS = 300;

type Linked = Awaited<ReturnType<ReturnType<typeof deployments.client>['linkedPrs']>>;
type Memo<K, T> = Map<K, { at: number; value: Promise<T> }>;

/** One shared load per key within `ttl`; a failed load is forgotten. */
function memo<K, T>(map: Memo<K, T>, key: K, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = map.get(key);
  if (hit && Date.now() - hit.at < ttl) {
    return hit.value;
  }
  const value = load();
  map.set(key, { at: Date.now(), value });
  value.catch(() => map.delete(key));
  return value;
}

/** Release status (master tag, staging/production) of work items, computed in the background and cached. */
export class ReleaseTracker {
  private readonly cache = new Map<number, { at: number; ttl: number; status?: ReleaseStatus }>();
  private readonly linked: Memo<number, Linked> = new Map();
  private readonly states: Memo<string, ComponentState> = new Map();
  private readonly componentLists: Memo<string, string[]> = new Map();
  private readonly queue: number[] = [];
  /** Subtask -> the item whose status lists it. */
  private readonly parents = new Map<number, number>();
  private running = false;
  private warnedAt = 0;

  /** Something changed on these items (or their subtasks): recompute them now. */
  invalidate(ids: number[]): void {
    const affected = new Set(ids.flatMap((id) => [id, ...(this.parents.has(id) ? [this.parents.get(id)!] : [])]));
    for (const id of affected) {
      this.linked.delete(id);
      const hit = this.cache.get(id);
      if (hit) {
        this.cache.set(id, { ...hit, at: 0 });
        if (!this.queue.includes(id)) {
          this.queue.unshift(id);
        }
      }
    }
    void this.drain();
  }

  /** What is known now; unknown or stale items are computed in the background and announced on the `releases` topic. */
  peek(ids: number[], force = false): Record<number, ReleaseStatus> {
    const out: Record<number, ReleaseStatus> = {};
    for (const id of [...new Set(ids)].slice(0, MAX_IDS)) {
      if (force) {
        this.linked.delete(id);
      }
      const hit = this.cache.get(id);
      if (hit?.status) {
        out[id] = hit.status;
      }
      if ((force || !hit || Date.now() - hit.at > hit.ttl) && !this.queue.includes(id)) {
        this.queue.push(id);
      }
    }
    void this.drain();
    return out;
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
        try {
          const status = await this.compute(id);
          this.cache.set(id, { at: Date.now(), ttl: status.prd && !status.blink ? SETTLED_MS : FRESH_MS, status });
        } catch (e) {
          // Keep the last known status; try again later.
          this.cache.set(id, { at: Date.now(), ttl: FRESH_MS, status: this.cache.get(id)?.status });
          if (Date.now() - this.warnedAt > FRESH_MS) {
            this.warnedAt = Date.now();
            console.warn(`Could not read the release status of #${id}: ${errorMessage(e)}`);
          }
        }
        bus.publish('releases', { id });
      }
    } finally {
      this.running = false;
    }
  }

  private prsOf(id: number): Promise<Linked> {
    return memo(this.linked, id, PRS_MS, () => deployments.client().linkedPrs(id, deployments.githubOrgs()));
  }

  private componentNames(): Promise<string[]> {
    return memo(this.componentLists, 'stg', FRESH_MS, () => deployments.client().components('stg'));
  }

  private stateOf(component: string): Promise<ComponentState> {
    return memo(this.states, component, STATE_MS, () => deployments.componentState(component));
  }

  private async compute(id: number): Promise<ReleaseStatus> {
    const client = deployments.client();
    const info = await this.prsOf(id);
    const isTask = info.type.toLowerCase() === 'task';
    // Deploy subtasks and the dev tasks live under the story; a task looks at its story's.
    const scope = isTask && info.parentId ? info.parentId : id;
    const scopeInfo = scope === id ? info : await this.prsOf(scope);
    const kids = await client.workItems(scopeInfo.childIds);
    kids.forEach((k) => this.parents.set(k.id, id));
    const devKids = kids.filter((k) => k.type.toLowerCase() === 'task' && k.state.toLowerCase() !== 'removed' && !isProcessTask(k.title));

    const unionOf = async (): Promise<LinkedPr[]> => {
      const lists = [scopeInfo.prs, ...(await Promise.all(devKids.map(async (k) => (await this.prsOf(k.id)).prs)))];
      return [...new Map(lists.flat().map((p) => [p.url, p])).values()];
    };
    const prs = isTask && info.prs.length ? info.prs : await unionOf();

    const names = await this.componentNames();
    const saved = deployments.repoComponents();
    const componentsOf = (repo: string): string[] => {
      const one = saved[repo.toLowerCase()] ?? saved[repo.split('/').pop()!.toLowerCase()];
      return one ? [one] : guessComponents(repo, names);
    };
    const wanted = [...new Set(prs.filter((p) => p.merged && p.tag).flatMap((p) => componentsOf(p.repo)))];
    const states: Record<string, ComponentState> = {};
    for (const c of wanted) {
      states[c] = await this.stateOf(c);
    }

    return evaluateRelease({ prs, components: componentsOf, states, deployTasks: kids });
  }
}

export const releases = new ReleaseTracker();
