import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { checkEngine, chooseEffort, chooseModel, effortAfterSwitch, engineModels, lastModels } from '../engine/models.js';
import { configuredEngineIds, defaultEngineId, engineSettings, isAcpEngine, listEngines } from '../engine/registry.js';
import { prLabels } from '../flows/github.js';
import { upstream } from '../mcp/upstream.js';
import { type ImageInput, runs } from '../runs/manager.js';
import { browserFrame, IMAGE_TYPES, listBrowserFrames, readConsole, runImage } from '../runs/live.js';
import type { TestEnvironment } from '../runs/prompts.js';
import type { Run, RunMeta } from '../runs/run.js';
import { type RepoConfig, defaults, settings } from '../settings.js';
import { usageThisMonth } from '../usage.js';
import { errorMessage } from '../util.js';
import { str } from '../validate.js';
import { HttpError, body, param, query } from '../http.js';
import { area } from './workitems.js';
import type { FastifyRequest } from 'fastify';
import { guard } from '../http.js';

export const MAX_IMAGES = 5;
const MAX_IMAGE_BASE64 = 7_000_000;
export const WITH_IMAGES_LIMIT = MAX_IMAGES * MAX_IMAGE_BASE64 + 1024 * 1024;

export function images(value: unknown): ImageInput[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_IMAGES) {
    throw new HttpError(400, `images must be a list of at most ${MAX_IMAGES} images`);
  }
  return value.map((i: { mimeType?: unknown; data?: unknown }) => {
    if (typeof i?.mimeType !== 'string' || !IMAGE_TYPES[i.mimeType]) {
      throw new HttpError(400, 'Images must be PNG, JPEG, GIF or WebP');
    }
    if (typeof i.data !== 'string' || !i.data || i.data.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(i.data)) {
      throw new HttpError(400, 'Image data must be base64 and at most 5 MB');
    }
    return { mimeType: i.mimeType, data: i.data };
  });
}

function requireRun(req: FastifyRequest): Run {
  const run = runs.get(param(req, 'id'));
  if (!run) {
    throw new HttpError(404, 'Run not found');
  }
  return run;
}

/** Message text, optional when images are attached. */
export function messageText(value: unknown, name: string, withImages: boolean): string {
  return withImages && (value === undefined || value === '') ? '' : str(value, name, 50_000);
}

export function registerRunsRoutes(app: FastifyInstance): void {
  // ---------- runs and chat ----------
  app.get('/api/runs', async (req) => {
    const q = query(req);
    return runs.list(Math.min(500, Number(q.limit ?? 100)), q.kind);
  });

  app.get('/api/runs/tree', async (req) => runs.tree(query(req).archived === '1'));

  app.post('/api/runs/archive', async (req) => {
    const b = body<{ ids?: unknown; archived?: boolean }>(req);
    if (!Array.isArray(b.ids)) {
      throw new HttpError(400, 'ids must be a list of run ids');
    }
    const ids = b.ids.filter((i): i is string => typeof i === 'string').slice(0, 1000);
    return { changed: runs.archive(ids, b.archived !== false) };
  });

  app.get('/api/runs/:id', async (req) => {
    const run = requireRun(req);
    return { snapshot: run.snapshot(), transcript: run.transcript };
  });

  // Live view of what the agent runs: `orrery-live` console output and the browser frames.
  app.get('/api/runs/:id/console', async (req) => {
    return guard(400, async () => readConsole(param(req, 'id'), Math.max(0, Number(query(req).offset ?? 0) || 0)));
  });
  app.get('/api/runs/:id/browser', async (req) => {
    return guard(400, async () => listBrowserFrames(param(req, 'id')));
  });
  app.get('/api/runs/:id/browser/:n', async (req, reply) => {
    let frame: ReturnType<typeof browserFrame>;
    try {
      frame = browserFrame(param(req, 'id'), Number(param(req, 'n')));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    if (!frame || !existsSync(frame.file)) {
      throw new HttpError(404, 'Frame not found');
    }
    return reply.type(frame.mimeType).header('Cache-Control', 'private, max-age=86400, immutable').send(readFileSync(frame.file));
  });

  app.post('/api/chat', { bodyLimit: WITH_IMAGES_LIMIT }, async (req) => {
    // The engine is always the default one of Settings > Engines.
    const b = body<{ message: string; images?: unknown; servers?: string[]; environment?: string; model?: string; effort?: string }>(req);
    const pasted = images(b.images);
    let model: string | undefined;
    let effort: string | undefined;
    try {
      const chosen = defaultEngineId();
      model = chooseModel('chat', b.model, chosen);
      effort = isAcpEngine(chosen) ? chooseEffort(model, b.effort, chosen) : undefined;
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    const run = runs.createChat({
      message: messageText(b.message, 'message', pasted.length > 0),
      images: pasted,
      servers: Array.isArray(b.servers) ? b.servers.filter((s) => upstream.config(s)) : undefined,
      environment: ['dev', 'stg', 'prd', 'local'].includes(b.environment ?? '') ? b.environment : undefined,
      model,
      effort,
    });
    return run.snapshot();
  });

  app.get('/api/usage', async () => usageThisMonth());

  app.post('/api/pr-labels', async (req) => {
    const urls = (req.body as { urls?: unknown })?.urls;
    return prLabels(Array.isArray(urls) ? urls.filter((u): u is string => typeof u === 'string').slice(0, 100) : []);
  });

  app.get('/api/models', async (req) => {
    const q = query(req);
    const s = engineSettings();
    const engine = typeof q.engine === 'string' && q.engine ? q.engine : s.default;
    if (!listEngines().some((e) => e.id === engine)) {
      throw new HttpError(400, 'Unknown engine');
    }
    const configured =
      engine === 'copilot' ? s.copilotModel : isAcpEngine(engine) ? s.acp?.[engine]?.model : s.apis?.find((c) => `api:${c.id}` === engine)?.model;
    try {
      const list = await engineModels(engine, !!q.refresh);
      return { ...list, engine, configured: configured ?? null, last: lastModels() };
    } catch (e) {
      throw new HttpError(502, `Could not list the models of ${engine}: ${errorMessage(e)}`);
    }
  });

  /** Connection test of a saved engine: signed in (agents) or key accepted (API connections), and the models it offers. */
  app.post('/api/engines/:id/check', async (req) => {
    const id = param(req, 'id');
    if (!configuredEngineIds().includes(id)) {
      throw new HttpError(400, 'Unknown engine: save the settings first');
    }
    return checkEngine(id);
  });

  app.post('/api/runs/:id/message', { bodyLimit: WITH_IMAGES_LIMIT }, async (req) => {
    const run = requireRun(req);
    const b = body<{ text: string; images?: unknown }>(req);
    const pasted = images(b.images);
    void runs.send(run, messageText(b.text, 'text', pasted.length > 0), pasted);
    return run.snapshot();
  });

  app.post('/api/runs/:id/restore', async (req) => {
    const run = requireRun(req);
    try {
      runs.restore(run, Number(body<{ ts?: unknown }>(req).ts));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { snapshot: run.snapshot(), transcript: run.transcript };
  });

  app.post('/api/runs/:id/fork', async (req) => {
    const run = requireRun(req);
    return guard(400, async () => runs.fork(run, Number(body<{ ts?: unknown }>(req).ts)).snapshot());
  });

  /** Model, reasoning effort, MCP servers and environment of a chat, from its next message on. */
  app.post('/api/runs/:id/settings', async (req) => {
    const run = requireRun(req);
    const b = body<{ model?: unknown; effort?: unknown; servers?: unknown; environment?: unknown }>(req);
    const change: Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>> = {};
    try {
      const engine = run.meta.engine ?? engineSettings().default;
      if ((b.model !== undefined || b.effort !== undefined) && !isAcpEngine(engine)) {
        throw new Error('Only agent chats can change their model here');
      }
      if (b.model !== undefined) {
        change.model = chooseModel('chat', b.model, engine);
        change.effort = effortAfterSwitch(change.model, run.meta.effort, engine);
      }
      if (b.effort !== undefined) {
        change.effort = chooseEffort('model' in change ? change.model : run.meta.model, b.effort, engine);
      }
      if (b.servers !== undefined) {
        if (!Array.isArray(b.servers)) {
          throw new Error('servers must be a list of MCP server names');
        }
        change.servers = [...new Set(b.servers.filter((s): s is string => typeof s === 'string' && !!upstream.config(s)))];
      }
      if (b.environment !== undefined) {
        change.environment = typeof b.environment === 'string' && ['dev', 'stg', 'prd', 'local'].includes(b.environment) ? b.environment : undefined;
      }
      runs.configureChat(run, change);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return run.snapshot();
  });

  app.get('/api/runs/:id/images/:name', async (req, reply) => {
    let image: ReturnType<typeof runImage>;
    try {
      image = runImage(param(req, 'id'), param(req, 'name'));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    if (!image || !existsSync(image.file)) {
      throw new HttpError(404, 'Image not found');
    }
    return reply.type(image.mimeType).header('Cache-Control', 'private, max-age=86400, immutable').send(readFileSync(image.file));
  });

  /** Starts the same task again as a new run (the old transcript stays). */
  app.post('/api/runs/:id/restart', async (req) => {
    const run = requireRun(req);
    if (run.busy) {
      throw new HttpError(409, 'Stop the run before restarting it');
    }
    const m = run.meta;
    if (!m.workItemId) {
      throw new HttpError(400, 'Only runs started from a work item can be restarted');
    }
    const a = area(m.areaName);
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === m.repo);
    try {
      switch (run.kind) {
        case 'test':
          return (await runs.startTest(a, m.workItemId, (m.environment as TestEnvironment) ?? 'dev', repo)).snapshot();
        case 'implement':
          if (!repo) {
            throw new Error(`Repository ${m.repo ?? ''} is no longer configured in Settings`);
          }
          return (await runs.startImplement(a, m.workItemId, repo, m.implementMode)).snapshot();
        case 'subtask':
          return (await runs.startSubtask(a, m.workItemId, m.auto, m.instructions)).snapshot();
        default:
          throw new Error(`A ${run.kind} run cannot be restarted from here`);
      }
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/runs/:id/permission', async (req) => {
    const run = runs.get(param(req, 'id'));
    const b = body<{ id: string; allow: boolean }>(req);
    if (!run?.resolvePermission(String(b.id), !!b.allow)) {
      throw new HttpError(404, 'No pending permission');
    }
    return run.snapshot();
  });

  app.post('/api/runs/:id/stop', async (req) => {
    await runs.stop(param(req, 'id'));
    return { ok: true };
  });

  app.delete('/api/runs/:id', async (req) => {
    await runs.delete(param(req, 'id'));
    return { ok: true };
  });
}
