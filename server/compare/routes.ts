import type { FastifyInstance } from 'fastify';
import { checkModel, chooseEffort } from '../engine/models.js';
import { listEngines } from '../engine/registry.js';
import { badRequest, body, guard, HttpError, param } from '../http.js';
import { upstream } from '../mcp/upstream.js';
import { runs } from '../runs/manager.js';
import { area } from '../routes/workitems.js';
import { type RepoConfig, defaults, settings } from '../settings.js';
import { htmlToText, refOf } from '../trackers/common.js';
import { errorMessage } from '../util.js';
import { str } from '../validate.js';
import { type CapacityLimits, sampleHost } from './capacity.js';
import { WORKFLOWS, workflowProblem } from './workflows.js';
import { MAX_CANDIDATES, MIN_CANDIDATES, compare, engineInfo, limits, plan } from './service.js';
import { readCandidateFile, store } from './store.js';
import { type CandidateSpec, type JudgeSpec, type Strategy, type TaskSpec, CRITERIA, TASK_KINDS, type TaskKind } from './types.js';

const STRATEGIES: Strategy[] = ['auto', 'parallel', 'sequential'];

function taskKind(value: unknown): TaskKind {
  if (!TASK_KINDS.includes(value as TaskKind)) {
    throw badRequest(`kind must be one of ${TASK_KINDS.join(', ')}`);
  }
  return value as TaskKind;
}

function price(value: unknown): CandidateSpec['price'] {
  const p = value as { inputPerM?: unknown; outputPerM?: unknown } | undefined;
  if (!p || (p.inputPerM === undefined && p.outputPerM === undefined)) {
    return undefined;
  }
  const inputPerM = Number(p.inputPerM ?? 0);
  const outputPerM = Number(p.outputPerM ?? 0);
  if (![inputPerM, outputPerM].every((n) => Number.isFinite(n) && n >= 0 && n < 100_000)) {
    throw badRequest('price must be dollars per million tokens (0 or more)');
  }
  return inputPerM || outputPerM ? { inputPerM, outputPerM } : undefined;
}

/** The engines and models to compare; coding tasks need agents with a shell and files, so API connections only take investigations. */
function candidates(value: unknown, kind: TaskKind, strict: boolean): CandidateSpec[] {
  if (!Array.isArray(value) || value.length < MIN_CANDIDATES || value.length > MAX_CANDIDATES) {
    throw badRequest(`Pick between ${MIN_CANDIDATES} and ${MAX_CANDIDATES} engines or models to compare.`);
  }
  const enabled = listEngines();
  return value.map((raw: Record<string, unknown>, i) => {
    const engine = typeof raw?.engine === 'string' ? raw.engine : '';
    const info = engineInfo(engine);
    if (!enabled.some((e) => e.id === engine)) {
      throw badRequest(`Candidate ${i + 1}: the engine "${info.label}" is not enabled in Settings > Engines.`);
    }
    if (info.kind === 'api' && kind !== 'investigate') {
      throw badRequest(`Candidate ${i + 1}: "${info.label}" is an API connection without a shell or files. Use it for investigations, or pick a coding agent.`);
    }
    if (!strict) {
      return { engine };
    }
    const workflow = WORKFLOWS.find((w) => w.id === raw.workflow)?.id ?? 'none';
    const problem = workflow !== 'none' && kind === 'investigate' ? 'Frameworks are for code tasks.' : workflowProblem(workflow, engine);
    if (problem) {
      throw badRequest(`Candidate ${i + 1}: ${problem}`);
    }
    try {
      const model = checkModel(raw.model, engine);
      return {
        engine,
        workflow,
        model,
        effort: info.kind === 'acp' ? chooseEffort(model, raw.effort, engine) : undefined,
        label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : undefined,
        price: price(raw.price),
      };
    } catch (e) {
      throw badRequest(`Candidate ${i + 1}: ${errorMessage(e)}`);
    }
  });
}

function judge(value: unknown): JudgeSpec | undefined {
  const j = value as Record<string, unknown> | undefined;
  if (!j || typeof j.engine !== 'string' || !j.engine) {
    return undefined;
  }
  if (!listEngines().some((e) => e.id === j.engine)) {
    throw badRequest('The judge engine is not enabled in Settings > Engines.');
  }
  try {
    const model = checkModel(j.model, j.engine);
    const passes = Math.floor(Number(j.passes ?? 3));
    if (!(passes >= 1 && passes <= 7)) {
      throw new Error('passes must be 1 to 7');
    }
    return { engine: j.engine, passes, model, effort: engineInfo(j.engine).kind === 'acp' ? chooseEffort(model, j.effort, j.engine) : undefined };
  } catch (e) {
    throw badRequest(`Judge: ${errorMessage(e)}`);
  }
}

/** The setup command, the hidden acceptance test and your own framework. */
function checks(t: Record<string, unknown>): Pick<TaskSpec, 'setupCommand' | 'acceptance' | 'customWorkflow'> {
  const line = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const a = t.acceptance as Record<string, unknown> | undefined;
  let acceptance: TaskSpec['acceptance'];
  if (a) {
    const path = str(a.path, 'acceptance test path', 300).trim().replace(/\\/g, '/');
    if (/^[/~]|^[a-z]:|(^|\/)\.\.(\/|$)|(^|\/)\.git(\/|$)/i.test(path)) {
      throw badRequest('The acceptance test path must be inside the repository.');
    }
    acceptance = { path, content: str(a.content, 'acceptance test', 200_000), command: str(a.command, 'acceptance test command', 500) };
  }
  const c = t.customWorkflow as Record<string, unknown> | undefined;
  let customWorkflow: TaskSpec['customWorkflow'];
  if (c) {
    const list = (v: unknown, max: number): string[] =>
      Array.isArray(v)
        ? v
            .map((x) => line(x, max))
            .filter((x): x is string => !!x)
            .slice(0, 12)
        : [];
    const phases = list(c.phases, 4000);
    const artifacts = list(c.artifacts, 200);
    if (!phases.length) {
      throw badRequest('Your own framework needs at least one step.');
    }
    if (artifacts.some((x) => /^[:/]|\.\./.test(x))) {
      throw badRequest('Framework files are folders or files inside the repository.');
    }
    customWorkflow = { name: str(c.name, 'framework name', 40), setup: line(c.setup, 500), phases, artifacts };
  }
  return { setupCommand: line(t.setupCommand, 500), acceptance, customWorkflow };
}

/** The task of the request; a work item is read from its tracker so every candidate gets the same text. */
async function task(value: unknown): Promise<TaskSpec> {
  const t = (value ?? {}) as Record<string, unknown>;
  const kind = taskKind(t.kind);
  const repoName = typeof t.repo === 'string' && t.repo ? t.repo : undefined;
  if (repoName && !settings.get<RepoConfig[]>('repos', defaults.repos).some((r) => r.name === repoName)) {
    throw badRequest(`Repository "${repoName.slice(0, 80)}" is not configured in Settings.`);
  }
  if (kind !== 'investigate' && !repoName) {
    throw badRequest('Pick the repository the agents work in.');
  }
  const servers = Array.isArray(t.servers) ? [...new Set(t.servers.filter((s): s is string => typeof s === 'string'))] : [];
  if (kind === 'investigate') {
    for (const s of servers) {
      const cfg = upstream.config(s);
      if (!cfg?.enabled) {
        throw badRequest(`MCP server "${s.slice(0, 60)}" is not enabled.`);
      }
      if (!cfg.readOnly) {
        throw badRequest(`MCP server "${s}" can change data. Unattended comparisons only use read-only servers: set it read-only in MCP servers first.`);
      }
    }
  }
  const verifyCommand = typeof t.verifyCommand === 'string' && t.verifyCommand.trim() ? t.verifyCommand.trim().slice(0, 500) : undefined;
  const extra = checks(t);
  const ref = t.workItem as { id?: unknown; area?: unknown } | undefined;
  if (ref?.id !== undefined) {
    const id = Number(ref.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw badRequest('workItem.id must be a work item number');
    }
    const a = area(typeof ref.area === 'string' ? ref.area : undefined);
    const wi = await guard(502, () => runs.workItem(a, id));
    if (!wi) {
      throw new HttpError(404, `Work item ${id} not found`);
    }
    const parent = wi.parentId ? await runs.workItem(a, wi.parentId).catch(() => undefined) : undefined;
    const text = (html?: string): string => (html ? htmlToText(html).trim() : '');
    const prompt = [
      `${refOf(wi)} (${wi.type}): ${wi.title}`,
      text(wi.description),
      wi.acceptanceCriteria ? `Acceptance criteria:\n${text(wi.acceptanceCriteria)}` : '',
      parent ? `Parent ${refOf(parent)}: ${parent.title}\n${text(parent.description)}` : '',
      typeof t.prompt === 'string' && t.prompt.trim() ? `Extra guidance:\n${t.prompt.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      kind,
      title: `${refOf(wi)} ${wi.title}`.slice(0, 200),
      prompt: prompt.slice(0, 20_000),
      workItem: { id: wi.id, title: wi.title, url: wi.url, type: wi.type, area: a.name },
      repo: repoName,
      servers,
      verifyCommand,
      ...extra,
    };
  }
  return { kind, title: str(t.title, 'title', 200), prompt: str(t.prompt, 'prompt', 20_000), repo: repoName, servers, verifyCommand, ...extra };
}

const FILES = { patch: 'changes.patch', answer: 'answer.md', verify: 'verify.log', events: 'events.jsonl' } as const;

function limitsFrom(b: Record<string, unknown>): CapacityLimits {
  const n = (v: unknown, name: string, min: number, max: number): number => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < min || x > max) {
      throw badRequest(`${name} must be between ${min} and ${max}`);
    }
    return x;
  };
  return {
    reserveCpu: n(b.reserveCpu, 'reserveCpu', 0, 64),
    reserveMemMb: n(b.reserveMemMb, 'reserveMemMb', 0, 1_000_000),
    criticalMemMb: n(b.criticalMemMb, 'criticalMemMb', 128, 100_000),
    maxConcurrent: Math.floor(n(b.maxConcurrent, 'maxConcurrent', 0, 32)),
  };
}

export function registerCompareRoutes(app: FastifyInstance): void {
  /** What the "new comparison" form offers: engines, repositories, read-only MCP servers, the machine and your limits. */
  app.get('/api/compare/meta', async () => ({
    engines: listEngines().map((e) => ({ id: e.id, label: e.label, kind: e.kind, model: e.model })),
    repos: settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => r.name),
    servers: upstream
      .statusList()
      .filter((s) => s.enabled && s.readOnly)
      .map((s) => ({ name: s.name, title: s.title, envTag: s.envTag })),
    criteria: CRITERIA,
    workflows: WORKFLOWS,
    limits: limits(),
    host: await sampleHost(),
    running: compare.activeCount(),
    maxCandidates: MAX_CANDIDATES,
    minCandidates: MIN_CANDIDATES,
  }));

  app.get('/api/compare/limits', async () => limits());

  app.put('/api/compare/limits', async (req) => {
    const next = limitsFrom({ ...limits(), ...body<Record<string, unknown>>(req) });
    settings.set('compare.limits', next);
    return next;
  });

  /** Can the machine take these candidates at the same time? The answer the form shows before anything starts. */
  app.post('/api/compare/capacity', async (req) => {
    const b = body<{ taskKind?: unknown; candidates?: unknown; strategy?: unknown; concurrency?: unknown }>(req);
    const kind = taskKind(b.taskKind ?? 'implement');
    const specs = candidates(b.candidates, kind, false);
    const strategy = STRATEGIES.includes(b.strategy as Strategy) ? (b.strategy as Strategy) : 'auto';
    return guard(400, () => plan(specs, kind, strategy, b.concurrency === undefined ? undefined : Number(b.concurrency)));
  });

  app.get('/api/compare', async () => compare.list());

  app.post('/api/compare', async (req) => {
    const b = body<Record<string, unknown>>(req);
    const spec = await task(b.task);
    if ((b.candidates as { workflow?: unknown }[] | undefined)?.some?.((c) => c?.workflow === 'custom') && !spec.customWorkflow) {
      throw badRequest('Describe your own framework first.');
    }
    const strategy = STRATEGIES.includes(b.strategy as Strategy) ? (b.strategy as Strategy) : 'auto';
    const timeout = Number(b.timeoutMinutes ?? 30);
    if (!Number.isFinite(timeout) || timeout < 5 || timeout > 240) {
      throw badRequest('timeoutMinutes must be between 5 and 240');
    }
    return compare.create({
      task: spec,
      candidates: candidates(b.candidates, spec.kind, true),
      strategy,
      concurrency: b.concurrency === undefined || b.concurrency === null ? undefined : Number(b.concurrency),
      force: b.force === true,
      judge: judge(b.judge),
      timeoutMinutes: timeout,
    });
  });

  app.get('/api/compare/:id', async (req) => {
    const view = compare.get(param(req, 'id'));
    if (!view) {
      throw new HttpError(404, 'Comparison not found');
    }
    return view;
  });

  app.delete('/api/compare/:id', async (req) => {
    await compare.remove(param(req, 'id'));
    return { ok: true };
  });

  app.post('/api/compare/:id/stop', async (req) => {
    await compare.stop(param(req, 'id'));
    return { ok: true };
  });

  app.post('/api/compare/:id/candidates/:cid/stop', async (req) => {
    await compare.stopCandidate(param(req, 'id'), param(req, 'cid'));
    return { ok: true };
  });

  /** Your own verdict on one candidate: 1 to 5 stars and a note; `stars: 0` clears it. */
  app.post('/api/compare/:id/candidates/:cid/rating', async (req) => {
    const b = body<{ stars?: unknown; note?: unknown }>(req);
    const stars = Number(b.stars);
    if (!Number.isFinite(stars) || stars < 0 || stars > 5) {
      throw badRequest('stars must be 0 to 5');
    }
    return compare.rate(param(req, 'id'), param(req, 'cid'), stars === 0 ? null : { stars, note: typeof b.note === 'string' ? b.note : undefined });
  });

  app.post('/api/compare/:id/winner', async (req) => {
    const b = body<{ candidateId?: unknown }>(req);
    compare.setWinner(param(req, 'id'), typeof b.candidateId === 'string' && b.candidateId ? b.candidateId : null);
    return { ok: true };
  });

  app.post('/api/compare/:id/judge', async (req) => {
    const b = body<{ judge?: unknown }>(req);
    await guard(400, () => compare.rejudge(param(req, 'id'), judge(b.judge)));
    return { ok: true };
  });

  /** Files a candidate left: the patch, the final answer, the verification output and the event log (the last 400 KB). */
  app.get('/api/compare/:id/candidates/:cid/files/:name', async (req, reply) => {
    const name = FILES[param(req, 'name') as keyof typeof FILES];
    const id = param(req, 'id');
    const cid = param(req, 'cid');
    const cand = store.getCandidate(cid);
    if (!name || !cand || cand.comparisonId !== id) {
      throw new HttpError(404, 'File not found');
    }
    let text = readCandidateFile(id, cid, name);
    if (text === undefined) {
      throw new HttpError(404, 'The candidate has not written this file (yet)');
    }
    if (name === 'events.jsonl' && text.length > 400_000) {
      text = text.slice(-400_000).replace(/^[^\n]*\n/, '');
    }
    return reply.type('text/plain; charset=utf-8').send(text);
  });
}
