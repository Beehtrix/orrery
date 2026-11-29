import type { FastifyInstance, FastifyRequest } from 'fastify';
import { runs } from '../runs/manager.js';
import { errorMessage } from '../util.js';
import { flows } from './service.js';
import { type PrMode, STEP_KINDS, type StepKind, type StepScope, templateOf } from './types.js';

const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];

const wrap = async <T>(status: number, fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw Object.assign(new Error(errorMessage(e)), { statusCode: (e as { statusCode?: number }).statusCode ?? status });
  }
};

/** Flow plus the live state of the runs its steps started. */
const view = (f: NonNullable<ReturnType<typeof flows.get>>) => ({
  ...f,
  template: templateOf(f),
  workItemUrls: flows.workItemUrls(f),
  steps: f.steps.map((s) => ({
    ...s,
    runs: s.runIds.map((id) => {
      const r = runs.get(id);
      return r
        ? { id, kind: r.kind, status: r.status, title: r.title, progress: r.meta.progress?.text }
        : { id, kind: 'unknown', status: 'unknown', title: id };
    }),
  })),
});

const ids = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);

const flowTasks = (v: unknown) =>
  (Array.isArray(v) ? (v as { id: unknown; title: unknown; repo: unknown }[]) : [])
    .filter((t) => ids([t?.id]).length)
    .map((t) => ({ id: Number(t.id), title: String(t.title ?? '').slice(0, 300), repo: String(t.repo ?? '') }));

const prMode = (v: unknown): PrMode | undefined => (v === 'single' || v === 'per-task' ? v : undefined);

export function registerFlowRoutes(app: FastifyInstance): void {
  app.get('/api/flows/templates', async () => ({ templates: flows.templates(), kinds: STEP_KINDS }));

  app.put('/api/flows/templates', async (req) =>
    wrap(400, () => flows.saveTemplate((req.body ?? {}) as { id?: string; name: string; steps: { kind: StepKind; scope: StepScope }[] })),
  );

  app.delete('/api/flows/templates/:id', async (req) => {
    flows.deleteTemplate(param(req, 'id'));
    return { ok: true };
  });

  app.get('/api/flows', async () => flows.list().map(view));

  app.get('/api/flows/stories', async () => flows.storyFlows());

  app.get('/api/flows/:id', async (req) => {
    const f = flows.get(param(req, 'id'));
    if (!f) {
      throw Object.assign(new Error('Flow not found'), { statusCode: 404 });
    }
    return view(f);
  });

  app.post('/api/flows', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const story = b.story as { id?: unknown; title?: unknown; url?: unknown } | undefined;
    return wrap(400, async () =>
      view(
        await flows.start({
          area: String(b.area ?? ''),
          story: { id: ids([story?.id])[0] ?? 0, title: String(story?.title ?? '').slice(0, 300), url: typeof story?.url === 'string' ? story.url : undefined },
          tasks: flowTasks(b.tasks),
          templateId: typeof b.templateId === 'string' ? b.templateId : undefined,
          steps: Array.isArray(b.steps) ? (b.steps as { kind: StepKind; scope: StepScope }[]) : undefined,
          model: typeof b.model === 'string' && /^[\w.:-]{1,100}$/.test(b.model) ? b.model : undefined,
          autopilot: b.autopilot === true,
          autoMerge: b.autoMerge === true,
          prMode: prMode(b.prMode),
        }),
      ),
    );
  });

  app.get('/api/flows/:id/story-tasks', async (req) => wrap(502, () => flows.storyTasks(param(req, 'id'))));

  app.post('/api/flows/pull-request', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return wrap(400, async () =>
      view(
        await flows.adoptPr({
          url: typeof b.url === 'string' ? b.url.trim().slice(0, 500) : '',
          autopilot: b.autopilot !== false,
          autoMerge: b.autoMerge === true,
          model: typeof b.model === 'string' && /^[\w.:-]{1,100}$/.test(b.model) ? b.model : undefined,
        }),
      ),
    );
  });

  app.put('/api/flows/:id/tasks', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return wrap(400, async () => view(await flows.edit(param(req, 'id'), { tasks: flowTasks(b.tasks), prMode: prMode(b.prMode) })));
  });

  app.patch('/api/flows/:id', async (req) =>
    wrap(400, () => view(flows.update(param(req, 'id'), (req.body ?? {}) as { autopilot?: boolean; autoMerge?: boolean }))),
  );

  app.post('/api/flows/:id/pause', async (req) => wrap(400, () => view(flows.pause(param(req, 'id')))));
  app.post('/api/flows/:id/resume', async (req) => wrap(400, () => view(flows.resume(param(req, 'id')))));
  app.post('/api/flows/:id/stop', async (req) => wrap(400, async () => view(await flows.stop(param(req, 'id')))));

  app.delete('/api/flows/:id', async (req) =>
    wrap(400, () => {
      flows.delete(param(req, 'id'));
      return { ok: true };
    }),
  );

  app.post('/api/flows/:id/steps/:stepId/findings', async (req) => {
    const b = (req.body ?? {}) as { decisions?: unknown; repo?: unknown };
    const decisions = (Array.isArray(b.decisions) ? (b.decisions as Record<string, unknown>[]) : [])
      .filter((d) => typeof d?.id === 'string' && (d.action === 'fix' || d.action === 'accept'))
      .map((d) => ({ id: String(d.id), action: d.action as 'fix' | 'accept', reason: typeof d.reason === 'string' ? d.reason.slice(0, 2000) : undefined }));
    const repo = typeof b.repo === 'string' && b.repo ? b.repo : undefined;
    return wrap(400, async () => view(await flows.decideFindings(param(req, 'id'), param(req, 'stepId'), { decisions, repo })));
  });

  app.post('/api/flows/:id/steps/:stepId/:action', async (req) => {
    const action = param(req, 'action');
    if (!['skip', 'retry', 'remove', 'continue', 'merge', 'set-pr'].includes(action)) {
      throw Object.assign(new Error('Unknown action'), { statusCode: 400 });
    }
    const value = ((req.body ?? {}) as { value?: string }).value;
    return wrap(400, async () => view(await flows.stepAction(param(req, 'id'), param(req, 'stepId'), action as 'skip', value)));
  });
}
