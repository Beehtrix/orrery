import type { FastifyInstance } from 'fastify';
import { taskActions, withTaskActions } from '../trackers/taskActions.js';
import { normalizeArea, searchPeople, searchWorkItems, trackerFor } from '../trackers/index.js';
import { type TrackerKind } from '../trackers/types.js';
import { categoryOf, isOpenState, refOf } from '../trackers/common.js';
import { TRACKER_PROFILES } from '../trackers/profiles.js';
import { deployTaskEnv, deployTaskTitle, findDeployTask, releases } from '../deploy/releases.js';
import { chooseModel } from '../engine/models.js';
import { codingAgent } from '../engine/registry.js';
import { runs } from '../runs/manager.js';
import type { TestEnvironment } from '../runs/prompts.js';
import type { ImplementMode } from '../runs/run.js';
import { type TrackerArea, type RepoConfig, defaults, settings } from '../settings.js';
import type { FieldUpdate, WorkItem } from '../trackers/types.js';
import { errorMessage } from '../util.js';
import { signOffList, str, validateArea } from '../validate.js';
import { HttpError, body, param, query } from '../http.js';
import { guard } from '../http.js';

export function area(name: string | undefined): TrackerArea {
  const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
  const chosen = areas.find((a) => a.name === name) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
  if (!chosen) {
    throw new HttpError(400, 'No work tracking board configured. Add one in Settings > Work tracking.');
  }
  return chosen;
}

export const workItemCache = new Map<string, { at: number; data: unknown }>();
/** Forgets the cached lists of one board, or of every board. */
export function invalidateWorkItems(boardName?: string): void {
  for (const key of [...workItemCache.keys()]) {
    if (!boardName || key.startsWith(`${boardName}|`)) {
      workItemCache.delete(key);
    }
  }
}

// State categories per board and item type, read from the tracker's workflow (they rarely change).
const stateCategoryCache = new Map<string, { at: number; categories: Promise<Map<string, string>> }>();

/** The items with the category of their state: the tracker's workflow when it can be read, else a guess from the name. */
async function withStateCategories(a: TrackerArea, items: WorkItem[]): Promise<WorkItem[]> {
  const byType = new Map<string, Map<string, string>>();
  await Promise.all(
    [...new Set(items.map((w) => w.type))].map(async (type) => {
      const key = `${a.name}|${a.provider}|${type}`;
      let entry = stateCategoryCache.get(key);
      if (!entry || Date.now() - entry.at > 30 * 60_000) {
        entry = {
          at: Date.now(),
          categories: runs
            .workItemStates(a, type)
            .then((states) => new Map(states.filter((st) => st.category).map((st) => [st.name.toLowerCase(), String(st.category)])))
            .catch(() => new Map<string, string>()),
        };
        stateCategoryCache.set(key, entry);
      }
      byType.set(type, await entry.categories);
    }),
  );
  return items.map((w) => ({ ...w, stateCategory: byType.get(w.type)?.get(w.state.toLowerCase()) ?? categoryOf(w.state) }));
}

const hitOf = (
  w: Pick<WorkItem, 'id' | 'title' | 'type' | 'state'> & { key?: string; url?: string },
): { id: number; key?: string; title: string; type: string; state: string; url?: string } => ({
  id: w.id,
  key: w.key,
  title: w.title,
  type: w.type,
  state: w.state,
  url: w.url,
});

/** The user story or bug a work item belongs to: itself, or a task's parent. */
async function taskParent(a: TrackerArea, id: number): Promise<WorkItem> {
  const wi = await runs.workItem(a, id);
  if (!wi) {
    throw new HttpError(404, 'Work item not found');
  }
  if (wi.type.toLowerCase() !== 'task') {
    return wi;
  }
  const parent = wi.parentId ? await runs.workItem(a, wi.parentId) : undefined;
  if (!parent) {
    throw new HttpError(400, `${refOf(wi)} has no user story or bug above it`);
  }
  return parent;
}

export function registerWorkitemsRoutes(app: FastifyInstance): void {
  // ---------- work items ----------
  app.get('/api/workitems', async (req) => {
    const q = query(req);
    const a = area(q.area);
    const view = q.view === 'backlog' ? 'backlog' : 'sprint';
    const key = `${a.name}|${view}|${q.iteration ?? ''}`;
    const cached = workItemCache.get(key);
    if (cached && !q.refresh && Date.now() - cached.at < 120_000) {
      return cached.data;
    }
    try {
      const snapshot = await runs.loadWorkItems(a, view, q.iteration || undefined);
      const data = { area: a.name, ...snapshot, items: (await withStateCategories(a, snapshot.items)).map(withTaskActions) };
      workItemCache.set(key, { at: Date.now(), data });
      return data;
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/states', async (req) => {
    const q = query(req);
    return guard(502, async () => runs.workItemStates(area(q.area), str(q.type, 'type', 100)));
  });

  app.put('/api/workitems/:id/state', async (req) => {
    const b = body<{ area?: string; state: string }>(req);
    const a = area(b.area);
    const fields: FieldUpdate = { state: str(b.state, 'state', 100) };
    try {
      const item = await runs.updateWorkItem(a, Number(param(req, 'id')), fields);
      releases.invalidate([Number(param(req, 'id')), ...(item?.parentId ? [item.parentId] : [])]);
      invalidateWorkItems(a.name);
      return item && withTaskActions((await withStateCategories(a, [item]))[0]);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.put('/api/workitems/:id/assignee', async (req) => {
    const b = body<{ area?: string; assignee: string }>(req);
    const a = area(b.area);
    const assignee = String(b.assignee ?? '').trim();
    if (assignee.length > 256) {
      throw new HttpError(400, 'assignee is too long');
    }
    try {
      const item = await runs.updateWorkItem(a, Number(param(req, 'id')), { assignee });
      invalidateWorkItems(a.name);
      return item && withTaskActions(item);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/members', async (req) => runs.teamMembers(area(query(req).area)));

  // Open "Deploy to <env>" tasks of the current sprint: the work items waiting for this release.
  app.get('/api/workitems/deploy-suggestions', async (req) => {
    const env = query(req).env;
    if (env !== 'stg' && env !== 'prd') {
      throw new HttpError(400, 'env must be stg or prd');
    }
    try {
      const { items } = await runs.loadWorkItems(area(query(req).area), 'sprint');
      const byId = new Map(items.map((w) => [w.id, w]));
      return {
        items: items
          .filter((w) => w.type.toLowerCase() === 'task' && isOpenState(w.state) && deployTaskEnv(w.title) === env)
          .map((w) => ({
            id: w.id,
            key: w.key,
            title: w.title,
            type: w.type,
            state: w.state,
            parentId: w.parentId,
            parentTitle: w.parentId ? byId.get(w.parentId)?.title : undefined,
          })),
      };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  // The story behind a picked work item and its "Deploy to <env>" task, so the New deployment dialog can offer it or create it.
  app.get('/api/workitems/:id/deploy-task', async (req) => {
    const q = query(req);
    if (q.env !== 'stg' && q.env !== 'prd') {
      throw new HttpError(400, 'env must be stg or prd');
    }
    const a = area(q.area);
    try {
      const parent = await taskParent(a, Number(param(req, 'id')));
      const existing = findDeployTask(
        (await runs.workItemChildren(a, parent.id)).filter((w) => w.type.toLowerCase() === 'task'),
        q.env,
      );
      return {
        parent: hitOf(parent),
        existing: existing && { ...hitOf(existing), parentId: parent.id, parentTitle: parent.title },
        title: deployTaskTitle(q.env),
      };
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(502, errorMessage(e));
    }
  });

  // A task under a user story or bug, in its area and sprint, assigned to you by default.
  app.post('/api/workitems/:id/tasks', async (req) => {
    const b = body<{ area?: string; title: string; assignToMe?: boolean }>(req);
    const title = str(b.title, 'title', 255).trim();
    if (!title) {
      throw new HttpError(400, 'title is required');
    }
    const a = area(b.area);
    try {
      const parent = await runs.workItem(a, Number(param(req, 'id')));
      if (!parent) {
        throw new HttpError(404, 'Work item not found');
      }
      if (parent.type.toLowerCase() === 'task') {
        throw new HttpError(400, 'A task goes under a user story or bug, not under another task');
      }
      const me = b.assignToMe === false ? undefined : (await runs.teamMembers(a)).me;
      const id = await runs.createChildTask(a, parent, title, undefined, me?.email ? { assignee: me.email } : {});
      releases.invalidate([parent.id]);
      invalidateWorkItems(a.name);
      const created = await runs.workItem(a, id).catch(() => undefined);
      return { ...hitOf(created ?? { id, title, type: 'Task', state: 'New' }), parentId: parent.id, parentTitle: parent.title };
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/search', async (req) => {
    const text = (query(req).q ?? '').trim().slice(0, 200);
    if (!text) {
      return { items: [] };
    }
    try {
      const found = await searchWorkItems(area(query(req).area), text);
      return { items: found.map((w) => ({ id: w.id, key: w.key, title: w.title, type: w.type, state: w.state, parentId: w.parentId })) };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  /**
   * Connection test of a board, saved or not: reads its sprints and items with the stored token and reports what it found,
   * so the settings can offer its item types and task states.
   */
  app.post('/api/boards/check', async (req) => {
    let board: TrackerArea;
    try {
      board = normalizeArea(validateArea({ ...body<{ board: Partial<TrackerArea> }>(req).board, name: 'check', signOff: [] }));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    const profile = TRACKER_PROFILES[board.provider];
    try {
      const tracker = trackerFor(board);
      const [sprint, backlog] = await Promise.all([tracker.load('sprint'), tracker.load('backlog')]);
      const items = [...sprint.items, ...backlog.items];
      const types = [...new Set(items.filter((w) => w.type.toLowerCase() !== 'task').map((w) => w.type))].sort();
      const childType = items.find((w) => w.type.toLowerCase() === 'task')?.type ?? 'Task';
      const taskStates = profile.states === 'workflow' ? (await tracker.states(childType).catch(() => [])).map((st) => st.name) : [];
      const sprintName = profile.sprint.singular.toLowerCase();
      const message = [
        sprint.iterations.length
          ? `${sprint.iterations.length} ${sprint.iterations.length === 1 ? sprintName : profile.sprint.plural.toLowerCase()}${sprint.iteration ? `, current: ${sprint.iteration.name}` : `, none current`}`
          : `no ${profile.sprint.plural.toLowerCase()} (only the backlog is listed)`,
        `${backlog.items.length} open item${backlog.items.length === 1 ? '' : 's'} in the backlog`,
      ].join('; ');
      return { ok: true, message: `Connected: ${message}.`, types, taskStates };
    } catch (e) {
      return { ok: false, message: errorMessage(e), types: [], taskStates: [] };
    }
  });

  app.get('/api/people', async (req) => {
    const text = (query(req).q ?? '').trim();
    if (text.length < 2) {
      return { people: [] };
    }
    try {
      const { organization, provider } = query(req);
      // Boards not saved yet are searched by their organization.
      const target = organization
        ? normalizeArea({
            name: '',
            provider: (provider as TrackerKind) ?? 'azure-devops',
            organization: str(organization, 'organization', 200),
            project: query(req).project ?? '',
            team: '',
            areaPath: '',
            workItemTypes: [],
            stateAfterPullRequest: '',
          })
        : area(query(req).area);
      return { people: await searchPeople(target, text.slice(0, 100)) };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.put('/api/areas/:name/sign-off', async (req) => {
    const name = param(req, 'name');
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas);
    if (!areas.some((a) => a.name === name)) {
      throw new HttpError(404, `Area ${name} not found`);
    }
    const signOff = signOffList(body<{ signOff?: unknown }>(req).signOff);
    settings.set(
      'tracker.areas',
      areas.map((a) => (a.name === name ? { ...a, signOff } : a)),
    );
    return { signOff };
  });

  app.post('/api/workitems/:id/implement', async (req) => {
    const b = body<{ area?: string; repo: string; mode?: ImplementMode; model?: string }>(req);
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === b.repo);
    if (!repo) {
      throw new HttpError(400, 'Pick one of the repositories configured in Settings');
    }
    const mode = b.mode ?? 'container';
    if (!['container', 'local', 'vscode'].includes(mode)) {
      throw new HttpError(400, 'mode must be container, local or vscode');
    }
    try {
      const model = mode === 'vscode' ? undefined : chooseModel('implement', b.model, codingAgent());
      const a = area(b.area);
      const id = Number(param(req, 'id'));
      const wi = await runs.workItem(a, id);
      if (wi && taskActions(wi)?.implement === false) {
        throw new Error(`#${id} "${wi.title}" (${wi.state}) is not a task to implement`);
      }
      const run = await runs.startImplement(a, id, repo, mode, model);
      // The run moves the task to Active shortly after starting, so drop the cached lists.
      setTimeout(() => invalidateWorkItems(a.name), 5000);
      return run.snapshot();
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/workitems/:id/subtask', async (req) => {
    const b = body<{ area?: string; instructions?: string }>(req);
    return (await runs.startSubtask(area(b.area), Number(param(req, 'id')), false, b.instructions)).snapshot();
  });

  app.post('/api/workitems/sprint-estimate', async (req) => {
    const b = body<{ area?: string; iteration?: string }>(req);
    return guard(400, async () => runs.startSprintEstimate(area(b.area), b.iteration || undefined));
  });

  app.post('/api/workitems/:id/test', async (req) => {
    const b = body<{ area?: string; environment: TestEnvironment; repo?: string }>(req);
    if (!['dev', 'staging', 'local'].includes(b.environment)) {
      throw new HttpError(400, 'environment must be dev, staging or local');
    }
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === b.repo);
    if (b.environment === 'local' && !repo) {
      throw new HttpError(400, 'Pick one of the repositories configured in Settings to test locally');
    }
    const a = area(b.area);
    const id = Number(param(req, 'id'));
    const wi = await runs.workItem(a, id);
    const allowed = wi && taskActions(wi)?.test;
    if (allowed && !allowed.includes(b.environment)) {
      throw new HttpError(400, `#${id} "${wi.title}" has no ${b.environment} test${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
    }
    return (await runs.startTest(a, id, b.environment, repo)).snapshot();
  });
}
