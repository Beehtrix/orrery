import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { upstream } from '../mcp/upstream.js';
import { rabbitmq } from '../rabbitmq/service.js';
import { runs } from '../runs/manager.js';
import { type TrackerArea, defaults, settings } from '../settings.js';
import { refOf } from '../trackers/common.js';
import { errorMessage } from '../util.js';
import { parseCurl } from './curl.js';
import type { LiveFrame, LiveInput } from './browser.js';
import { recorder } from './recorder.js';
import { toHtml, toJunit, toMarkdown, toWorkItemComment, toZip } from './report.js';
import { e2eRunner } from './runner.js';
import { readPageSnapshot } from './snapshot.js';
import {
  clearSignIn,
  deleteRun,
  deleteTest,
  E2eError,
  getEnvironment,
  getRun,
  getTest,
  listEnvironments,
  listRuns,
  listTests,
  runDir,
  saveEnvironments,
  saveRun,
  saveTest,
  setEnvironmentSecret,
  summarize,
  workItemRef,
} from './store.js';
import { DYNAMIC_VARIABLES } from './template.js';
import type { E2eTest } from './types.js';

const DEFINITION_FORMAT = 'orrery-e2e-test';
const ENVIRONMENT_NAMES: Record<string, RegExp> = { dev: /\bdev(elop(ment)?)?\b/i, staging: /\b(staging|stg|stage)\b/i };

/** The E2E environment for a Technical test (dev) or FA test (staging): same id, else a name that says so. */
export function environmentFor(kind: string, envs: { id: string; name: string }[]): { id: string; name: string } | undefined {
  const re = ENVIRONMENT_NAMES[kind];
  return envs.find((e) => e.id === kind) ?? (re ? envs.find((e) => re.test(e.id) || re.test(e.name)) : undefined);
}
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 5;
const MAX_IMAGE_BASE64 = 7_000_000;

const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];
const query = (req: FastifyRequest): Record<string, string | undefined> => req.query as Record<string, string | undefined>;
const body = <T>(req: FastifyRequest): T => (req.body ?? {}) as T;

const fileName = (s: string): string =>
  s
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'e2e';

function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof E2eError || (e as { statusCode?: number }).statusCode) {
      throw e;
    }
    throw new E2eError(400, errorMessage(e));
  }
}

function activeArea(): TrackerArea {
  const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas);
  const chosen = areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
  if (!chosen) {
    throw new E2eError(400, 'No Azure DevOps area configured. Add one in Settings.');
  }

  return chosen;
}

const EXPORTS: Record<string, { ext: string; type: string; build: (run: ReturnType<typeof getRun>) => string | Buffer }> = {
  html: { ext: 'html', type: 'text/html; charset=utf-8', build: (r) => toHtml(r) },
  md: { ext: 'md', type: 'text/markdown; charset=utf-8', build: (r) => toMarkdown(r) },
  json: { ext: 'json', type: 'application/json; charset=utf-8', build: (r) => JSON.stringify(r, null, 2) },
  junit: { ext: 'junit.xml', type: 'application/xml; charset=utf-8', build: (r) => toJunit(r) },
  zip: { ext: 'zip', type: 'application/zip', build: (r) => toZip(r) },
};

function sendFrame(reply: FastifyReply, frame: LiveFrame | undefined): FastifyReply {
  if (!frame) {
    throw new E2eError(404, 'No open browser');
  }

  return reply
    .type('image/jpeg')
    .header('Cache-Control', 'no-store')
    .header('X-Viewport', `${frame.width}x${frame.height}`)
    .header('X-Page-Url', encodeURI(frame.url))
    .header('X-Page-Title', encodeURIComponent(frame.title))
    .send(frame.data);
}

/** Mouse and keyboard from a live view, validated (they drive a real browser). */
function liveInputOf(b: Record<string, unknown>): LiveInput {
  const num = (v: unknown): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 10_000) {
      throw new E2eError(400, 'Invalid coordinates');
    }

    return n;
  };
  switch (b.type) {
    case 'click':
      return { type: 'click', x: num(b.x), y: num(b.y), button: b.button === 'right' ? 'right' : 'left', double: !!b.double };
    case 'type':
      return { type: 'type', text: String(b.text ?? '').slice(0, 10_000) };
    case 'press':
      if (typeof b.key !== 'string' || !/^((Control|Shift|Alt|Meta)\+)*[\w ]{1,20}$/.test(b.key)) {
        throw new E2eError(400, 'Invalid key');
      }

      return { type: 'press', key: b.key };
    case 'scroll':
      return { type: 'scroll', x: num(b.x), y: num(b.y), dy: Math.max(-5000, Math.min(5000, Number(b.dy) || 0)) };
    case 'navigate': {
      const url = String(b.url ?? '');
      if (!/^https?:\/\//i.test(url)) {
        throw new E2eError(400, 'Only http and https URLs');
      }

      return { type: 'navigate', url };
    }
    case 'back':
      return { type: 'back' };
    default:
      throw new E2eError(400, 'Unknown input');
  }
}

export function registerE2eRoutes(app: FastifyInstance): void {
  // ---------- tests ----------
  app.get('/api/e2e/tests', async (req) => {
    const wi = Number(query(req).workItem);

    return listTests(Number.isInteger(wi) && wi > 0 ? wi : undefined);
  });

  app.post('/api/e2e/tests', async (req) => guard(() => saveTest(body<Partial<E2eTest>>(req))));

  app.get('/api/e2e/tests/:id', async (req) => getTest(param(req, 'id')));

  app.put('/api/e2e/tests/:id', async (req) => guard(() => saveTest(body<Partial<E2eTest>>(req), param(req, 'id'))));

  app.delete('/api/e2e/tests/:id', async (req) => {
    const id = param(req, 'id');
    if (e2eRunner.activeIds().some((r) => getRun(r).testId === id)) {
      throw new E2eError(409, 'The test is running; cancel the run first.');
    }
    deleteTest(id);

    return { ok: true };
  });

  app.post('/api/e2e/tests/:id/duplicate', async (req) => {
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = getTest(param(req, 'id'));

    return saveTest({ ...rest, name: `${rest.name} (copy)`, steps: rest.steps.map(({ id: _s, ...s }) => s as E2eTest['steps'][number]) });
  });

  app.get('/api/e2e/tests/:id/definition', async (req, reply) => {
    const { id: _id, createdAt: _c, updatedAt: _u, ...test } = getTest(param(req, 'id'));
    void reply.header('Content-Disposition', `attachment; filename="${fileName(test.name)}.e2e.json"`);

    return { format: DEFINITION_FORMAT, version: 1, exportedAt: new Date().toISOString(), test };
  });

  app.post('/api/e2e/tests/import', async (req) => {
    const b = body<{ format?: string; test?: Partial<E2eTest> }>(req);
    if (b.format !== DEFINITION_FORMAT || !b.test || typeof b.test !== 'object') {
      throw new E2eError(400, 'This is not a Orrery end-to-end test definition');
    }

    return guard(() => saveTest({ ...b.test, steps: (b.test!.steps ?? []).map(({ id: _s, ...s }) => s as E2eTest['steps'][number]) }));
  });

  app.post('/api/e2e/tests/:id/run', async (req) => {
    const b = body<{ envId?: string; inputs?: Record<string, string>; only?: string[]; fromStepId?: string; seedFromRunId?: string }>(req);
    if (!b.envId) {
      throw new E2eError(400, 'Choose an environment');
    }

    return guard(() =>
      e2eRunner.start(param(req, 'id'), {
        envId: b.envId!,
        inputs: b.inputs && typeof b.inputs === 'object' ? b.inputs : undefined,
        only: Array.isArray(b.only) ? b.only.filter((s) => typeof s === 'string') : undefined,
        fromStepId: typeof b.fromStepId === 'string' ? b.fromStepId : undefined,
        seedFromRunId: typeof b.seedFromRunId === 'string' ? b.seedFromRunId : undefined,
      }),
    );
  });

  app.post('/api/e2e/parse-curl', async (req) => guard(() => parseCurl(String(body<{ text?: string }>(req).text ?? '').slice(0, 200_000))));

  // Technical and FA test tasks replay the tests of their story and keep the runs as their evidence.
  app.post('/api/e2e/workitems/:id/run', async (req) => {
    const storyId = Number(param(req, 'id'));
    const b = body<{ environment?: string; workItem?: unknown }>(req);
    const tests = Number.isInteger(storyId) && storyId > 0 ? listTests(storyId) : [];
    if (!tests.length) {
      throw new E2eError(404, `#${storyId} has no end-to-end test yet`);
    }
    const env = environmentFor(String(b.environment ?? ''), listEnvironments());
    if (!env) {
      throw new E2eError(
        400,
        `No E2E environment for ${b.environment}: add one named "${b.environment === 'staging' ? 'Staging' : 'Dev'}" in E2E tests > Environments.`,
      );
    }
    const workItem = workItemRef(b.workItem);

    return { env, runs: tests.map((t) => summarize(guard(() => e2eRunner.start(t.id, { envId: env.id, workItem })))) };
  });

  // ---------- runs ----------
  app.get('/api/e2e/runs', async (req) => {
    const q = query(req);
    const wi = Number(q.workItem);

    return listRuns({ testId: q.testId, workItemId: Number.isInteger(wi) && wi > 0 ? wi : undefined, limit: Number(q.limit ?? 100) || 100 });
  });

  app.get('/api/e2e/runs/:id', async (req) => {
    const run = getRun(param(req, 'id'));

    return { ...run, active: e2eRunner.activeIds().includes(run.id) };
  });

  app.post('/api/e2e/runs/:id/cancel', async (req) => summarize(e2eRunner.cancel(param(req, 'id'))));

  app.post('/api/e2e/runs/:id/steps/:stepId/decision', { bodyLimit: MAX_IMAGES * MAX_IMAGE_BASE64 + 1024 * 1024 }, async (req) => {
    const b = body<{ passed?: unknown; note?: unknown; images?: unknown }>(req);
    if (typeof b.passed !== 'boolean') {
      throw new E2eError(400, 'passed must be true or false');
    }
    const images = Array.isArray(b.images) ? b.images : [];
    if (images.length > MAX_IMAGES) {
      throw new E2eError(400, `At most ${MAX_IMAGES} images`);
    }
    for (const i of images as { mimeType?: unknown; data?: unknown }[]) {
      if (
        typeof i?.mimeType !== 'string' ||
        !IMAGE_TYPES.includes(i.mimeType) ||
        typeof i.data !== 'string' ||
        i.data.length > MAX_IMAGE_BASE64 ||
        !/^[A-Za-z0-9+/]+=*$/.test(i.data)
      ) {
        throw new E2eError(400, 'Images must be PNG, JPEG, GIF or WebP, base64, at most 5 MB');
      }
    }

    return summarize(
      e2eRunner.decide(param(req, 'id'), param(req, 'stepId'), {
        passed: b.passed,
        note: typeof b.note === 'string' ? b.note.slice(0, 5000) : undefined,
        images: images as { mimeType: string; data: string }[],
      }),
    );
  });

  app.delete('/api/e2e/runs/:id', async (req) => {
    const id = param(req, 'id');
    if (e2eRunner.activeIds().includes(id)) {
      throw new E2eError(409, 'The run is in progress; cancel it first.');
    }
    getRun(id);
    deleteRun(id);

    return { ok: true };
  });

  // Live view of the run's browser: a person signs in (or looks around) while the run waits.
  app.get('/api/e2e/runs/:id/live/frame', async (req, reply) => sendFrame(reply, await e2eRunner.liveFrame(param(req, 'id'))));

  app.post('/api/e2e/runs/:id/live/input', async (req) => {
    const ev = liveInputOf(body<Record<string, unknown>>(req));
    try {
      await e2eRunner.liveInput(param(req, 'id'), ev);
    } catch (e) {
      throw e instanceof E2eError ? e : new E2eError(502, errorMessage(e));
    }

    return { ok: true };
  });

  // ---------- recorder: the person uses the app in a live browser, the steps are written for them ----------
  app.post('/api/e2e/recordings', async (req) => {
    const b = body<{ testId?: unknown; envId?: unknown; url?: unknown }>(req);
    if (typeof b.testId !== 'string' || typeof b.envId !== 'string' || typeof b.url !== 'string') {
      throw new E2eError(400, 'testId, envId and url are required');
    }

    return recorder.start({ testId: b.testId, envId: b.envId, url: b.url.slice(0, 8000) });
  });

  app.get('/api/e2e/recordings/:id', async (req) => recorder.get(param(req, 'id')));

  app.get('/api/e2e/recordings/:id/frame', async (req, reply) => sendFrame(reply, await recorder.frame(param(req, 'id'))));

  app.post('/api/e2e/recordings/:id/input', async (req) => {
    const ev = liveInputOf(body<Record<string, unknown>>(req));
    try {
      return await recorder.input(param(req, 'id'), ev);
    } catch (e) {
      throw e instanceof E2eError ? e : new E2eError(502, errorMessage(e));
    }
  });

  app.put('/api/e2e/recordings/:id/mode', async (req) => recorder.setMode(param(req, 'id'), body<{ mode?: string }>(req).mode === 'check' ? 'check' : 'act'));

  app.delete('/api/e2e/recordings/:id/steps/:stepId', async (req) => recorder.removeStep(param(req, 'id'), param(req, 'stepId')));

  app.post('/api/e2e/recordings/:id/finish', async (req) => recorder.finish(param(req, 'id')));

  app.delete('/api/e2e/recordings/:id', async (req) => {
    await recorder.close(param(req, 'id'));

    return { ok: true };
  });

  // The elements of the page after a browser step, to pick what to check or click instead of writing selectors.
  app.get('/api/e2e/runs/:id/steps/:stepId/page', async (req) => {
    const run = getRun(param(req, 'id'));
    const stepId = param(req, 'stepId');
    if (!run.steps.some((s) => s.stepId === stepId && s.page)) {
      throw new E2eError(404, 'No page was kept for this step');
    }
    const snapshot = readPageSnapshot(runDir(run.id), stepId);
    if (!snapshot) {
      throw new E2eError(404, 'No page was kept for this step');
    }

    return snapshot;
  });

  app.get('/api/e2e/runs/:id/artifacts/:file', async (req, reply) => {
    const file = param(req, 'file');
    if (!/^[\w.-]{1,120}$/.test(file) || file.startsWith('.')) {
      throw new E2eError(400, 'Invalid file name');
    }
    const run = getRun(param(req, 'id'));
    const artifact = run.steps.flatMap((s) => s.artifacts).find((a) => a.file === file);
    const full = path.join(runDir(run.id), file);
    if (!artifact || !existsSync(full)) {
      throw new E2eError(404, 'Artifact not found');
    }

    return reply.type(artifact.mimeType).header('Cache-Control', 'private, max-age=86400, immutable').send(readFileSync(full));
  });

  app.get('/api/e2e/runs/:id/export', async (req, reply) => {
    const run = getRun(param(req, 'id'));
    const format = EXPORTS[String(query(req).format ?? 'html')];
    if (!format) {
      throw new E2eError(400, 'Unknown format');
    }
    const stamp = new Date(run.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const name = `${fileName(run.testName)}-${fileName(run.env.name)}-${stamp}.${format.ext}`;
    const inline = query(req).inline === '1' && format.ext === 'html';

    return reply
      .type(format.type)
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name}"`)
      .send(format.build(run));
  });

  app.post('/api/e2e/runs/:id/comment', async (req) => {
    const run = getRun(param(req, 'id'));
    if (!run.workItem) {
      throw new E2eError(400, 'The test is not linked to a work item');
    }
    if (e2eRunner.activeIds().includes(run.id)) {
      throw new E2eError(409, 'Wait until the run has finished');
    }
    try {
      await runs.addWorkItemComment(activeArea(), run.workItem.id, toWorkItemComment(run, `${config.publicUrl}/#/e2e/runs/${run.id}`));
    } catch (e) {
      throw new E2eError(502, `Could not comment on ${refOf(run.workItem)}: ${errorMessage(e)}`);
    }
    run.postedToWorkItemAt = Date.now();
    saveRun(run);

    return { ok: true, postedAt: run.postedToWorkItemAt };
  });

  // ---------- environments ----------
  app.get('/api/e2e/environments', async () => listEnvironments());

  app.put('/api/e2e/environments', async (req) => guard(() => saveEnvironments(body<{ environments?: unknown }>(req).environments)));

  app.delete('/api/e2e/environments/:id/sign-in', async (req) => {
    getEnvironment(param(req, 'id'));
    clearSignIn(param(req, 'id'));

    return listEnvironments();
  });

  app.put('/api/e2e/environments/:id/secrets/:key', async (req) => {
    guard(() => setEnvironmentSecret(param(req, 'id'), param(req, 'key'), String(body<{ value?: unknown }>(req).value ?? '')));

    return listEnvironments();
  });

  // ---------- what steps can use ----------
  app.get('/api/e2e/meta', async () => ({
    mcpServers: upstream
      .statusList()
      .map((s) => ({ name: s.name, title: s.title, state: s.state, envTag: s.envTag, readOnly: s.readOnly, enabled: s.enabled })),
    rabbitConnections: rabbitmq.list().map((c) => ({ id: c.id, name: c.name, state: c.state })),
    dynamicVariables: DYNAMIC_VARIABLES,
    activeRuns: e2eRunner.activeIds().length,
  }));

  app.get('/api/e2e/meta/mcp/:name/tools', async (req) => {
    const name = param(req, 'name');
    if (!upstream.config(name)) {
      throw new E2eError(404, 'Unknown server');
    }

    return upstream
      .visibleTools(name)
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, readOnly: !!t.annotations?.readOnlyHint }));
  });
}
