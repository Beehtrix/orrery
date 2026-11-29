import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const d = fs.mkdtempSync(`${os.tmpdir()}/orrery-compare-`);
  process.env.ORRERY_DATA = d;
  process.env.ORRERY_AUTH = 'none';

  return d;
});

/** What the fake engines did, and the machine the planner sees. */
const fake = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  delayMs: 25,
  garbledJudge: false,
  prompts: [] as { engine: string; text: string }[],
  host: { cpuCores: 16, cpuBusy: 0.05, memTotalMb: 32_768, memAvailableMb: 24_000, limitedBy: 'host', platform: 'linux', sampledAt: 0 } as Record<
    string,
    unknown
  >,
  reset(): void {
    this.active = 0;
    this.maxActive = 0;
    this.prompts = [];
    this.delayMs = 25;
    this.garbledJudge = false;
    this.host = { cpuCores: 16, cpuBusy: 0.05, memTotalMb: 32_768, memAvailableMb: 24_000, limitedBy: 'host', platform: 'linux', sampledAt: 0 };
  },
}));

vi.mock('../server/compare/capacity', async (original) => ({
  ...(await original<object>()),
  sampleHost: async () => ({ ...fake.host, sampledAt: Date.now() }),
}));

vi.mock('../server/engine/registry', async (original) => {
  const real = await original<typeof import('../server/engine/registry')>();
  type Options = Parameters<ReturnType<typeof real.engineFor>['createSession']>[0];
  return {
    ...real,
    engineFor: (id: string) => ({
      id,
      label: id,
      createSession: (o: Options) => {
        let cancelled = false;
        return {
          model: `${id}-model`,
          sessionId: `s-${id}`,
          async start() {},
          async prompt(text: string) {
            fake.prompts.push({ engine: id, text });
            fake.active++;
            fake.maxActive = Math.max(fake.maxActive, fake.active);
            try {
              const judging = /impartial reviewer|could not be read/.test(text);
              o.onEvent({ kind: 'tool', id: 't1', title: 'search', status: 'in_progress', toolKind: 'search' });
              await new Promise((r) => setTimeout(r, fake.delayMs));
              if (cancelled) {
                return 'cancelled';
              }
              o.onEvent({ kind: 'tool', id: 't1', status: 'completed' });
              o.onEvent({ kind: 'tool', id: 't2', title: 'read', status: 'failed', toolKind: 'read' });
              if (judging && fake.garbledJudge) {
                o.onEvent({ kind: 'message', text: 'I cannot score these.' });
              } else if (judging) {
                // Gives the candidate whose answer says "claude" the best marks; the letters are shuffled, so read them off the prompt.
                const blocks = text.split('## Candidate ').slice(1);
                const verdict = blocks.map((b) => ({
                  label: b[0],
                  issues: b.includes('Answer from claude')
                    ? []
                    : ['accuracy', 'depth', 'evidence', 'actionability'].map((criterion) => ({
                        criterion,
                        severity: 'blocker',
                        inScope: true,
                        claim: 'wrong',
                        evidence: 'Answer from',
                      })),
                  summary: 's',
                  strengths: ['s'],
                }));
                o.onEvent({ kind: 'message', text: `\`\`\`json\n${JSON.stringify({ candidates: verdict })}\n\`\`\`` });
              } else {
                o.onEvent({ kind: 'message', text: `Answer from ${id}` });
                o.bridge.reportStatus({ summary: `summary of ${id}` });
              }
              o.onUsage?.({ inputTokens: 1000, outputTokens: 200, model: `${id}-model` });
              o.onUsage?.({ cost: { amount: id === 'claude' ? 0.5 : 0.25, currency: 'USD' } });
              return 'end_turn';
            } finally {
              fake.active--;
            }
          },
          async cancel() {
            cancelled = true;
          },
          dispose() {},
        };
      },
    }),
  };
});

const { registerApi } = await import('../server/api');
const { openDb } = await import('../server/db');
const { settings } = await import('../server/settings');
const { initVault } = await import('../server/vault');
const { compare } = await import('../server/compare/service');
const { emptyMetrics } = await import('../server/compare/types');
const { store } = await import('../server/compare/store');
type View = import('../server/compare/types').ComparisonView;

let app: FastifyInstance;

beforeAll(async () => {
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('engine', { default: 'copilot', acp: { claude: { enabled: true }, codex: { enabled: true } } });
  app = Fastify();
  registerApi(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => fake.reset());

const task = { kind: 'investigate', title: 'Why is it slow?', prompt: 'Find out why exports are slow.' };
const three = [{ engine: 'claude' }, { engine: 'codex' }, { engine: 'copilot' }];

async function start(body: Record<string, unknown>): Promise<{ status: number; body: View & { error?: string } }> {
  const res = await app.inject({ method: 'POST', url: '/api/compare', payload: { task, candidates: three, ...body } });
  return { status: res.statusCode, body: res.json() };
}

async function finished(id: string): Promise<View> {
  for (let i = 0; i < 400; i++) {
    const view = compare.get(id)!;
    if (['done', 'failed', 'stopped'].includes(view.status)) {
      return view;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('The comparison did not finish');
}

describe('running a comparison', () => {
  it('runs the candidates one after another when asked to, and records tokens, cost and tool calls of each', async () => {
    // When three candidates run sequentially
    const { status, body } = await start({ strategy: 'sequential' });
    expect(status).toBe(200);
    const view = await finished(body.id);

    // Then never more than one worked at a time
    expect(fake.maxActive).toBe(1);
    expect(view.status).toBe('done');
    expect(view.concurrency).toBe(1);
    // And every candidate has its own numbers
    for (const c of view.candidates) {
      expect(c.status).toBe('done');
      expect(c.metrics.tokens).toMatchObject({ input: 1000, output: 200, total: 1200 });
      expect(c.metrics.toolCalls).toMatchObject({ total: 2, failed: 1 });
      expect(c.metrics.turns).toBe(1);
      expect(c.actualModel).toBe(`${c.spec.engine}-model`);
      expect(c.summary).toBe(`summary of ${c.spec.engine}`);
      expect(c.metrics.answer?.words).toBeGreaterThan(0);
      expect(c.runId).toBeTruthy();
    }
    expect(view.candidates.map((c) => c.metrics.cost)).toEqual([
      { source: 'reported', usd: 0.5, amount: 0.5, currency: 'USD' },
      { source: 'reported', usd: 0.25, amount: 0.25, currency: 'USD' },
      { source: 'reported', usd: 0.25, amount: 0.25, currency: 'USD' },
    ]);
  });

  it('runs them in parallel on a machine that can take it', async () => {
    fake.delayMs = 120;
    const { body } = await start({ strategy: 'parallel' });
    const view = await finished(body.id);
    expect(view.concurrency).toBe(3);
    expect(fake.maxActive).toBe(3);
    expect(view.capacity?.verdict).toBe('ok');
  });

  it('picks how many at once from the machine when left on auto', async () => {
    // Room for two agents' worth of memory after the reserve: 1536 + 2 x 800 (investigations are lighter) + a margin
    fake.host.memAvailableMb = 3300;
    fake.delayMs = 120;
    const { body } = await start({ strategy: 'auto', candidates: [...three, { engine: 'claude' }] });
    const view = await finished(body.id);
    expect(view.concurrency).toBe(2);
    expect(fake.maxActive).toBeLessThanOrEqual(2);
    expect(view.candidates.every((c) => c.status === 'done')).toBe(true);
  });

  it('records every observation in the event log of the candidate, as it happened', async () => {
    const { body } = await start({ strategy: 'sequential' });
    const view = await finished(body.id);
    const res = await app.inject({ method: 'GET', url: `/api/compare/${view.id}/candidates/${view.candidates[0].id}/files/events` });
    expect(res.statusCode).toBe(200);
    const events = res.body
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; inputTokens?: number; status?: string });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['status', 'session', 'first-output', 'tool', 'usage', 'finish']));
    expect(events.find((e) => e.type === 'usage' && e.inputTokens)?.inputTokens).toBe(1000);
    expect(events.filter((e) => e.type === 'status').map((e) => e.status)).toEqual(['preparing', 'running', 'done']);
  });

  it('keeps the final answer of each candidate', async () => {
    const { body } = await start({ strategy: 'sequential' });
    const view = await finished(body.id);
    const res = await app.inject({ method: 'GET', url: `/api/compare/${view.id}/candidates/${view.candidates[1].id}/files/answer` });
    expect(res.body).toBe('Answer from codex');
  });

  it('gives every candidate exactly the same task text', async () => {
    const { body } = await start({ strategy: 'sequential' });
    await finished(body.id);
    const texts = fake.prompts.map((p) => p.text);
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain('Find out why exports are slow.');
  });
});

describe('protecting the machine', () => {
  it('refuses to run in parallel when memory would run out, and says what to do instead', async () => {
    fake.host.memAvailableMb = 1700;
    const { status, body } = await start({ strategy: 'parallel' });
    expect(status).toBe(409);
    expect(body.error).toMatch(/Not started/);
    expect(body.error).toMatch(/one after another/i);
  });

  it('asks for confirmation when the machine would only be strained, and runs once confirmed', async () => {
    // 3 candidates of 800 MB each: 2400 MB. Free 3800 leaves 2264 after the reserve, so not safe, but 3288 before memory runs out
    fake.host.memAvailableMb = 3800;
    const refused = await start({ strategy: 'parallel' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/Confirm to start anyway/);

    const accepted = await start({ strategy: 'parallel', force: true });
    expect(accepted.status).toBe(200);
    expect(accepted.body.capacity).toMatchObject({ verdict: 'warn', forced: true });
    await finished(accepted.body.id);
  });

  it('reports the plan before anything starts', async () => {
    fake.host.memAvailableMb = 1700;
    const res = await app.inject({
      method: 'POST',
      url: '/api/compare/capacity',
      payload: { taskKind: 'investigate', candidates: three, strategy: 'parallel' },
    });
    const plan = res.json() as { verdict: string; recommended: number; reasons: string[]; concurrency: number };
    expect(plan.verdict).toBe('block');
    expect(plan.recommended).toBe(1);
    expect(plan.concurrency).toBe(3);
    expect(plan.reasons.join(' ')).toMatch(/memory/);
  });

  it('does not start more agents on a saturated CPU even when parallel was forced, so the machine never gets worse than it is', async () => {
    // The CPU is nearly all busy: three at once is a strain the user accepted...
    fake.host.cpuBusy = 0.96;
    fake.delayMs = 60;
    const { status, body } = await start({ strategy: 'parallel', force: true });
    expect(status).toBe(200);
    expect(body.capacity?.verdict).toBe('warn');
    // ...but each candidate still waits until the one before it ended
    const view = await finished(body.id);
    expect(fake.maxActive).toBe(1);
    expect(view.candidates.every((c) => c.status === 'done')).toBe(true);
  });

  it('stays within the limit the user set', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/compare/limits', payload: { maxConcurrent: 2 } });
    expect(res.statusCode).toBe(200);
    try {
      const { status, body } = await start({ strategy: 'parallel' });
      expect(status).toBe(409);
      expect(body.error).toMatch(/limit is 2/);
      // The advised concurrency respects it too
      fake.delayMs = 100;
      const auto = await start({ strategy: 'auto' });
      const view = await finished(auto.body.id);
      expect(view.concurrency).toBeLessThanOrEqual(2);
      expect(fake.maxActive).toBeLessThanOrEqual(2);
    } finally {
      await app.inject({ method: 'PUT', url: '/api/compare/limits', payload: { maxConcurrent: 0 } });
    }
  });
});

describe('judging', () => {
  it('has the judge score the results without telling it who made them, and keeps its cost apart', async () => {
    const { body } = await start({ strategy: 'sequential', judge: { engine: 'copilot' } });
    const view = await finished(body.id);
    const judgePrompt = fake.prompts.find((p) => p.text.includes('impartial reviewer'))!;
    expect(judgePrompt.text).not.toMatch(/Claude Code|Codex|Copilot|-model/);
    // The candidate whose answer the fake judge liked got the high marks, wherever the shuffled letters put it
    const byEngine = Object.fromEntries(view.candidates.map((c) => [c.spec.engine, c.judgement?.overall]));
    expect(byEngine.claude).toBe(10);
    expect(view.candidates[0].judgement?.passes).toBe(3);
    expect(view.confidence?.reasons.join(' ')).toMatch(/Fewer than three runs/);
    expect(byEngine.codex).toBe(4);
    expect(view.judgeCost).toMatchObject({ source: 'reported', usd: 0.75 });
    expect(view.judgeError).toBeUndefined();
  });

  it('says so when the judge answers in a form that cannot be read, and still finishes the comparison', async () => {
    fake.garbledJudge = true;
    const { body } = await start({ strategy: 'sequential', judge: { engine: 'codex' } });
    const view = await finished(body.id);
    expect(view.status).toBe('done');
    expect(view.judgeError).toMatch(/expected format/);
    expect(view.candidates.every((c) => c.judgement === undefined)).toBe(true);
    // It was asked a second time before giving up
    expect(fake.prompts.filter((p) => p.engine === 'codex' && p.text.includes('could not be read'))).toHaveLength(3);
  });
});

describe('stopping and recovering', () => {
  it('stops everything that runs and skips what has not started', async () => {
    fake.delayMs = 400;
    const { body } = await start({ strategy: 'sequential' });
    await new Promise((r) => setTimeout(r, 80));
    await compare.stop(body.id);
    const view = await finished(body.id);
    expect(view.status).toBe('stopped');
    expect(view.candidates.map((c) => c.status)).toEqual(['stopped', 'skipped', 'skipped']);
  });

  it('marks what a restart interrupted as stopped', () => {
    const interrupted = {
      id: 'interrupted',
      title: 'x',
      status: 'running' as const,
      task: { kind: 'investigate' as const, title: 'x', prompt: 'x', servers: [] },
      strategy: 'auto' as const,
      concurrency: 1,
      timeoutMinutes: 30,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.create(interrupted, [
      {
        id: 'interrupted-1',
        comparisonId: 'interrupted',
        position: 0,
        spec: { engine: 'claude' },
        label: 'a',
        status: 'running',
        engineLabel: 'x',
        metrics: emptyMetrics(),
        updatedAt: 0,
      },
    ]);
    store.markInterrupted();
    expect(compare.get('interrupted')!.status).toBe('stopped');
    expect(compare.get('interrupted')!.candidates[0]).toMatchObject({ status: 'stopped', error: expect.stringMatching(/restart|stopped/i) });
  });
});

describe('what may be compared', () => {
  const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/compare', payload: { task, candidates: three, ...payload } });

  it('needs at least two candidates', async () => {
    const res = await post({ candidates: [{ engine: 'claude' }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/between 2 and 12/);
  });

  it('refuses an engine that is not enabled', async () => {
    const res = await post({ candidates: [{ engine: 'claude' }, { engine: 'gemini' }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not enabled/);
  });

  it('needs a repository for code changes', async () => {
    const res = await post({ task: { kind: 'implement', title: 't', prompt: 'p' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/repository/i);
  });

  it('refuses repositories that are not configured', async () => {
    const res = await post({ task: { kind: 'implement', title: 't', prompt: 'p', repo: 'nope' } });
    expect(res.statusCode).toBe(400);
  });

  it('needs a title and a prompt', async () => {
    expect((await post({ task: { kind: 'investigate', title: '', prompt: 'p' } })).statusCode).toBe(400);
    expect((await post({ task: { kind: 'bogus', title: 't', prompt: 'p' } })).statusCode).toBe(400);
  });

  it('refuses a timeout out of range', async () => {
    expect((await post({ timeoutMinutes: 1 })).statusCode).toBe(400);
  });

  it('keeps your rating and pick, once a candidate finished', async () => {
    const { body } = await start({ strategy: 'sequential' });
    const view = await finished(body.id);
    const cid = view.candidates[0].id;
    const rated = await app.inject({ method: 'POST', url: `/api/compare/${view.id}/candidates/${cid}/rating`, payload: { stars: 4, note: 'good' } });
    expect(rated.json().rating).toEqual({ stars: 4, note: 'good' });
    await app.inject({ method: 'POST', url: `/api/compare/${view.id}/winner`, payload: { candidateId: cid } });
    const after = compare.get(view.id)!;
    expect(after.winnerId).toBe(cid);
    expect(after.candidates[0].rating?.stars).toBe(4);
    const cleared = await app.inject({ method: 'POST', url: `/api/compare/${view.id}/candidates/${cid}/rating`, payload: { stars: 0 } });
    expect(cleared.json().rating).toBeUndefined();
  });

  it('deletes a comparison with its files', async () => {
    const { body } = await start({ strategy: 'sequential' });
    const view = await finished(body.id);
    const res = await app.inject({ method: 'DELETE', url: `/api/compare/${view.id}` });
    expect(res.statusCode).toBe(200);
    expect(compare.get(view.id)).toBeUndefined();
    const files = await app.inject({ method: 'GET', url: `/api/compare/${view.id}/candidates/${view.candidates[0].id}/files/events` });
    expect(files.statusCode).toBe(404);
  });
});
