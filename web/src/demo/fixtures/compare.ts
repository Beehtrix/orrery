/**
 * Model comparisons: one finished comparison to read, and "New comparison" running a scripted one in which three
 * fictitious engines work on the same task, one after another or in parallel as the simulated machine allows.
 */
import type { CandidateRecord, CandidateStatus, CapacityPlan, CompareMeta, ComparisonView } from '../../pages/compare/shared';
import { DemoHttpError, route } from '../router';
import { ago, DAY, emit, HOUR, MINUTE, newId } from '../util';
import { REPOS } from '../world';

const CRITERIA: CompareMeta['criteria'] = {
  implement: [
    { id: 'correctness', label: 'Correctness', hint: 'Does the change do what the task asks, without bugs?' },
    { id: 'completeness', label: 'Completeness', hint: 'Every requirement covered, with tests.' },
    { id: 'quality', label: 'Code quality', hint: 'Readable and consistent with the codebase.' },
    { id: 'safety', label: 'Safety', hint: 'No regressions or unrelated changes.' },
  ],
  investigate: [
    { id: 'accuracy', label: 'Accuracy', hint: 'Claims are true and backed by evidence.' },
    { id: 'depth', label: 'Depth', hint: 'Finds the root cause.' },
    { id: 'evidence', label: 'Evidence', hint: 'Cites where each fact came from.' },
    { id: 'actionability', label: 'Actionability', hint: 'Says what to do next.' },
  ],
  custom: [
    { id: 'correctness', label: 'Correctness', hint: 'The result is right.' },
    { id: 'completeness', label: 'Completeness', hint: 'Nothing is missing.' },
    { id: 'quality', label: 'Quality', hint: 'Clear and well made.' },
    { id: 'safety', label: 'Safety', hint: 'No risky side effects.' },
  ],
};

const HOST = { cpuCores: 8, cpuBusy: 0.22, memTotalMb: 16384, memAvailableMb: 9800, limitedBy: 'host' as const, platform: 'win32' };
const LOAD = { cpu: 1, memMb: 1400 };
const RESERVE_MB = 1536;
const CRITICAL_MB = 512;

let limits = { reserveCpu: 1, reserveMemMb: RESERVE_MB, criticalMemMb: CRITICAL_MB, maxConcurrent: 0 };

function planFor(count: number, strategy: string, explicit?: number): CapacityPlan & { concurrency: number } {
  const usableMem = HOST.memAvailableMb - limits.reserveMemMb;
  const usableCpu = HOST.cpuCores * (1 - HOST.cpuBusy) - limits.reserveCpu;
  const safe = Math.max(0, Math.min(count, Math.floor(usableMem / LOAD.memMb), Math.floor(usableCpu / LOAD.cpu)));
  const hard = Math.max(0, Math.min(count, Math.floor((HOST.memAvailableMb - limits.criticalMemMb) / LOAD.memMb), Math.floor((HOST.cpuCores * 1.5) / LOAD.cpu)));
  const recommended = Math.max(1, safe);
  const requested = Math.max(1, Math.min(count, explicit ?? (strategy === 'sequential' ? 1 : strategy === 'parallel' ? count : recommended)));
  const verdict = requested <= safe ? 'ok' : requested <= hard ? 'warn' : 'block';
  const needs = { cpu: requested * LOAD.cpu, memMb: requested * LOAD.memMb };
  const free = `${HOST.memAvailableMb} MB free of ${HOST.memTotalMb} MB`;
  const reasons =
    verdict === 'ok'
      ? [`${requested} at once fits: needs about ${needs.memMb} MB and ${needs.cpu} cores; the machine has ${free}.`]
      : verdict === 'warn'
        ? [`${requested} at once needs about ${needs.memMb} MB, more than the ${usableMem} MB left after keeping a reserve for the app (${free}). It will run, but slowly.`]
        : [`${requested} at once needs about ${needs.memMb} MB, but only ${HOST.memAvailableMb - limits.criticalMemMb} MB can be used before memory runs out (${free}). The machine could freeze.`];
  if (verdict !== 'ok' && recommended < requested) {
    reasons.push(recommended <= 1 ? 'Running them one after another needs the least.' : `${recommended} at once is safe here; the others wait their turn.`);
  }
  return {
    host: HOST,
    safeParallel: safe,
    hardLimit: hard,
    requested,
    recommended,
    concurrency: requested,
    verdict,
    reasons,
    needs,
    loads: Array.from({ length: count }, (_, i) => ({ ...LOAD, note: `Candidate ${i + 1}: agent process, builds and tests in its own checkout` })),
  };
}

const PATCH = `diff --git a/src/refunds/refundService.ts b/src/refunds/refundService.ts
--- a/src/refunds/refundService.ts
+++ b/src/refunds/refundService.ts
@@ -12,9 +12,22 @@ export class RefundService {
-  async refund(paymentId: string, amount: number): Promise<Refund> {
-    return this.gateway.refund(paymentId, amount);
+  async refund(paymentId: string, amount: number, idempotencyKey: string): Promise<Refund> {
+    const existing = await this.store.findByKey(idempotencyKey);
+    if (existing) {
+      if (existing.paymentId !== paymentId || existing.amount !== amount) {
+        throw new ConflictError('The idempotency key was used with different parameters.');
+      }
+      return existing;
+    }
+    const refund = await this.gateway.refund(paymentId, amount);
+    await this.store.save(idempotencyKey, refund);
+    return refund;
   }
diff --git a/test/refunds/refundService.test.ts b/test/refunds/refundService.test.ts
--- a/test/refunds/refundService.test.ts
+++ b/test/refunds/refundService.test.ts
@@ -0,0 +1,18 @@
+it('returns the first refund when the key repeats', async () => {
+  const first = await service.refund('pay_1', 500, 'key-1');
+  const second = await service.refund('pay_1', 500, 'key-1');
+  expect(second).toEqual(first);
+});
`;

interface Script {
  label: string;
  engineLabel: string;
  model: string;
  seconds: number;
  tokens: { input: number; output: number; cacheRead: number; reasoning: number };
  usd?: number;
  tools: number;
  failedTools: number;
  files: number;
  additions: number;
  deletions: number;
  testFiles: number;
  complexity: number;
  passed: boolean;
  scores: [number, number, number, number];
  summary: string;
  strengths: string[];
  weaknesses: string[];
}

const SCRIPTS: Script[] = [
  {
    label: 'Claude Code · opus (high)',
    engineLabel: 'Claude Code',
    model: 'claude-opus-4.5',
    seconds: 412,
    tokens: { input: 318_000, output: 41_200, cacheRead: 220_000, reasoning: 18_000 },
    usd: 2.84,
    tools: 61,
    failedTools: 3,
    files: 4,
    additions: 132,
    deletions: 11,
    testFiles: 2,
    complexity: 21,
    passed: true,
    scores: [9, 9, 8, 9],
    summary: 'Added the idempotency key to refunds, a conflict check for reused keys and tests for both paths.',
    strengths: ['Rejects a key reused with other parameters', 'Tests cover the repeat and the conflict'],
    weaknesses: ['Also reformatted an unrelated import'],
  },
  {
    label: 'Codex · gpt-5.1-codex',
    engineLabel: 'OpenAI Codex',
    model: 'gpt-5.1-codex',
    seconds: 268,
    tokens: { input: 204_000, output: 29_800, cacheRead: 120_000, reasoning: 31_000 },
    usd: 1.21,
    tools: 44,
    failedTools: 1,
    files: 3,
    additions: 74,
    deletions: 6,
    testFiles: 1,
    complexity: 16,
    passed: true,
    scores: [8, 7, 8, 9],
    summary: 'Idempotent refunds with a stored key; one test for the repeated request.',
    strengths: ['Small and focused change', 'Fast'],
    weaknesses: ['No test for a key reused with different parameters'],
  },
  {
    label: 'Copilot · claude-sonnet-4.5',
    engineLabel: 'GitHub Copilot CLI',
    model: 'claude-sonnet-4.5',
    seconds: 355,
    tokens: { input: 262_000, output: 36_100, cacheRead: 0, reasoning: 0 },
    usd: 0.9,
    tools: 52,
    failedTools: 9,
    files: 6,
    additions: 188,
    deletions: 41,
    testFiles: 1,
    complexity: 47,
    passed: false,
    scores: [6, 7, 5, 6],
    summary: 'Implemented the key check and refactored the refund store along the way.',
    strengths: ['Covers the conflict case'],
    weaknesses: ['Unrequested refactor of the store', 'One existing test now fails', 'Deeply nested branching in the new code'],
  },
];

const ENGINE_LABELS: Record<string, string> = { copilot: 'GitHub Copilot CLI', claude: 'Claude Code', codex: 'OpenAI Codex', 'api:ollama': 'Ollama (local)' };

const comparisons: ComparisonView[] = [];

function candidateFrom(id: string, position: number, s: Script, status: CandidateStatus, progress = 1): CandidateRecord {
  const t = s.tokens;
  const total = Math.round((t.input + t.output + t.reasoning) * progress);
  return {
    id: `${id}-${position + 1}`,
    comparisonId: id,
    position,
    spec: { engine: ['claude', 'codex', 'copilot'][position] ?? 'copilot', model: s.model },
    label: s.label,
    status,
    engineLabel: s.engineLabel,
    actualModel: s.model,
    branch: `compare/${id.slice(-6)}-${position + 1}`,
    startedAt: status === 'queued' ? undefined : Date.now() - s.seconds * 1000 * progress,
    endedAt: status === 'done' ? Date.now() : undefined,
    summary: status === 'done' ? s.summary : undefined,
    runId: undefined,
    metrics: {
      durationMs: Math.round(s.seconds * 1000 * progress),
      firstOutputMs: 2400 + position * 900,
      turns: 1,
      toolCalls: { total: Math.round(s.tools * progress), failed: Math.round(s.failedTools * progress), byKind: { read: 20, edit: 12, execute: 18 } },
      permissionsDenied: position === 2 ? 2 : 0,
      questions: 0,
      tokens: {
        input: Math.round(t.input * progress),
        output: Math.round(t.output * progress),
        cacheRead: Math.round(t.cacheRead * progress),
        cacheWrite: 0,
        reasoning: Math.round(t.reasoning * progress),
        total,
      },
      cost: s.usd === undefined ? { source: 'unknown' } : { source: position === 2 ? 'copilot-credits' : 'reported', usd: Math.round(s.usd * progress * 1000) / 1000 },
      diff:
        status === 'done'
          ? {
              files: s.files,
              additions: s.additions,
              deletions: s.deletions,
              newFiles: 1,
              testFiles: s.testFiles,
              testAdditions: s.testFiles * 18,
              patchBytes: 4200,
              patchTruncated: false,
              fileList: [],
            }
          : undefined,
      complexity: status === 'done' ? { branchDensity: s.complexity / 3, maxNesting: Math.ceil(s.complexity / 8), longestLine: 96, commentRatio: 0.08, score: s.complexity } : undefined,
      verify: status === 'done' ? { command: 'npm test', exitCode: s.passed ? 0 : 1, passed: s.passed, durationMs: 21_000, timedOut: false, outputTail: s.passed ? 'Tests  48 passed' : 'Tests  1 failed | 47 passed' } : undefined,
    },
    updatedAt: Date.now(),
  };
}

function judge(c: ComparisonView): void {
  c.candidates.forEach((cand, i) => {
    const s = SCRIPTS[i % SCRIPTS.length];
    const [correctness, completeness, quality, safety] = s.scores;
    cand.judgement = {
      scores: { correctness, completeness, quality, safety },
      overall: Math.round(((correctness + completeness + quality + safety) / 4) * 10) / 10,
      summary: s.summary,
      strengths: s.strengths,
      weaknesses: s.weaknesses,
    };
  });
}

function seed(): void {
  const id = 'demo-compare-refunds';
  const c: ComparisonView = {
    id,
    title: '#482 Make payment refunds idempotent',
    status: 'done',
    task: {
      kind: 'implement',
      title: '#482 Make payment refunds idempotent',
      prompt: 'Refund requests can be retried by clients. Accept an idempotency key and return the first refund when the same key arrives again. Reject a reused key with different parameters.',
      repo: REPOS[0].name,
      servers: [],
      verifyCommand: 'npm test',
      workItem: { id: 482, title: 'Make payment refunds idempotent', area: 'Payments' },
    },
    strategy: 'auto',
    concurrency: 2,
    timeoutMinutes: 30,
    judge: { engine: 'claude', model: 'claude-opus-4.5' },
    judgeCost: { source: 'reported', usd: 0.18 },
    capacity: { verdict: 'ok', safeParallel: 3, hardLimit: 4, reasons: ['2 at once fits.'], forced: false },
    confidence: { level: 'medium', reasons: ['Fewer than three runs per configuration: models vary from run to run, so a small difference may be chance.'] },
    createdAt: ago(3 * HOUR + 20 * MINUTE),
    updatedAt: ago(3 * HOUR),
    endedAt: ago(3 * HOUR),
    candidates: SCRIPTS.map((s, i) => candidateFrom(id, i, s, 'done')),
  };
  judge(c);
  c.candidates[0].rating = { stars: 5, note: 'Exactly what I would have written.' };
  c.winnerId = c.candidates[0].id;
  comparisons.push(c);
  const older: ComparisonView = { ...structuredClone(c), id: 'demo-compare-older', title: 'Why do invoice exports time out on Mondays?', createdAt: ago(2 * DAY), updatedAt: ago(2 * DAY), winnerId: undefined };
  older.task = { ...older.task, kind: 'investigate', title: older.title, verifyCommand: undefined };
  older.candidates = older.candidates.map((x, i) => ({ ...x, id: `demo-compare-older-${i + 1}`, comparisonId: older.id, rating: undefined, metrics: { ...x.metrics, diff: undefined, complexity: undefined, verify: undefined } }));
  comparisons.push(older);
}
seed();

/** Plays one comparison: candidates start as the plan allows, progress, finish, then the judge scores them. */
function simulate(c: ComparisonView): void {
  const startedAt = new Map<string, number>();
  const timer = setInterval(() => {
    const running = c.candidates.filter((x) => x.status === 'running');
    for (const cand of c.candidates.filter((x) => x.status === 'queued')) {
      if (running.length >= c.concurrency) {
        cand.waiting = c.concurrency === 1 ? 'Waiting for its turn: one at a time.' : `Waiting for a free slot (${c.concurrency} at a time).`;
        continue;
      }
      cand.status = 'running';
      cand.waiting = undefined;
      startedAt.set(cand.id, Date.now());
      running.push(cand);
    }
    for (const cand of running) {
      const s = SCRIPTS[cand.position % SCRIPTS.length];
      const progress = Math.min(1, (Date.now() - startedAt.get(cand.id)!) / 12_000);
      if (progress >= 1) {
        Object.assign(cand, candidateFrom(c.id, cand.position, s, 'done'), { label: cand.label, spec: cand.spec });
      } else {
        Object.assign(cand, candidateFrom(c.id, cand.position, s, 'running', progress), { label: cand.label, spec: cand.spec });
      }
    }
    if (c.candidates.every((x) => x.status === 'done')) {
      clearInterval(timer);
      if (c.judge) {
        c.status = 'judging';
        emit('compare', { id: c.id });
        setTimeout(() => {
          judge(c);
          c.judgeCost = { source: 'reported', usd: 0.18 };
          c.status = 'done';
          c.endedAt = Date.now();
          emit('compare', { id: c.id });
        }, 3000);
      } else {
        c.status = 'done';
        c.endedAt = Date.now();
      }
    }
    emit('compare', { id: c.id });
  }, 1000);
}

const find = (id: string): ComparisonView => {
  const c = comparisons.find((x) => x.id === id);
  if (!c) {
    throw new DemoHttpError(404, 'Comparison not found');
  }
  return c;
};

route('GET', '/api/compare/meta', (): CompareMeta => ({
  engines: [
    { id: 'copilot', label: 'GitHub Copilot CLI', kind: 'acp' },
    { id: 'claude', label: 'Claude Code', kind: 'acp' },
    { id: 'codex', label: 'OpenAI Codex', kind: 'acp' },
    { id: 'api:ollama', label: 'Ollama (local)', kind: 'api' },
  ],
  repos: REPOS.map((r) => r.name),
  servers: [{ name: 'datadog', title: 'Datadog', envTag: 'prd' }],
  workflows: [
    { id: 'none', label: 'No framework' },
    { id: 'speckit', label: 'Spec Kit', version: 'v1.4.5' },
    { id: 'openspec', label: 'OpenSpec', version: '2.2.0' },
    { id: 'custom', label: 'My own framework' },
  ],
  criteria: CRITERIA,
  limits,
  host: HOST,
  running: comparisons.filter((c) => c.status === 'running').length,
  maxCandidates: 12,
  minCandidates: 2,
}));

route('GET', '/api/compare/limits', () => limits);
route('PUT', '/api/compare/limits', (req) => {
  limits = { ...limits, ...req.body };
  return limits;
});

route('POST', '/api/compare/capacity', (req) => planFor((req.body.candidates ?? []).length || 2, req.body.strategy ?? 'auto', req.body.concurrency));

route('GET', '/api/compare', () => [...comparisons].sort((a, b) => b.createdAt - a.createdAt));

route('POST', '/api/compare', (req) => {
  const b = req.body;
  const count = (b.candidates ?? []).length;
  const p = planFor(count, b.strategy ?? 'auto', b.concurrency);
  if (p.verdict === 'block') {
    throw new DemoHttpError(409, `Not started: ${p.reasons.join(' ')}`);
  }
  if (p.verdict === 'warn' && !b.force) {
    throw new DemoHttpError(409, `Confirm to start anyway: ${p.reasons.join(' ')}`);
  }
  const id = newId('cmp');
  const c: ComparisonView = {
    id,
    title: b.task.title || `Work item ${b.task.workItem?.id ?? ''}`.trim() || 'New comparison',
    status: 'running',
    task: { ...b.task, servers: b.task.servers ?? [], prompt: b.task.prompt || 'The text of the work item.' },
    strategy: b.strategy ?? 'auto',
    concurrency: p.concurrency,
    timeoutMinutes: b.timeoutMinutes ?? 30,
    judge: b.judge,
    capacity: { verdict: p.verdict, safeParallel: p.safeParallel, hardLimit: p.hardLimit, reasons: p.reasons, forced: p.verdict === 'warn' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    candidates: [],
  };
  c.candidates = (b.candidates as { engine: string; model?: string; label?: string }[]).map((spec, i) => {
    const cand = candidateFrom(id, i, SCRIPTS[i % SCRIPTS.length], 'queued', 0);
    cand.spec = spec;
    cand.engineLabel = ENGINE_LABELS[spec.engine] ?? spec.engine;
    cand.label = spec.label || `${cand.engineLabel}${spec.model ? ` · ${spec.model}` : ''}`;
    return cand;
  });
  comparisons.unshift(c);
  simulate(c);
  return c;
});

route('GET', '/api/compare/:id', (req) => find(req.params.id));
route('DELETE', '/api/compare/:id', (req) => {
  const i = comparisons.findIndex((c) => c.id === req.params.id);
  if (i >= 0) {
    comparisons.splice(i, 1);
  }
  return { ok: true };
});
route('POST', '/api/compare/:id/stop', (req) => {
  const c = find(req.params.id);
  c.status = 'stopped';
  c.candidates.forEach((x) => (x.status = x.status === 'done' ? 'done' : 'stopped'));
  emit('compare', { id: c.id });
  return { ok: true };
});
route('POST', '/api/compare/:id/candidates/:cid/stop', (req) => {
  const cand = find(req.params.id).candidates.find((x) => x.id === req.params.cid);
  if (cand && cand.status !== 'done') {
    cand.status = 'stopped';
  }
  emit('compare', { id: req.params.id });
  return { ok: true };
});
route('POST', '/api/compare/:id/candidates/:cid/rating', (req) => {
  const cand = find(req.params.id).candidates.find((x) => x.id === req.params.cid);
  if (!cand) {
    throw new DemoHttpError(404, 'Candidate not found');
  }
  cand.rating = req.body.stars ? { stars: req.body.stars, note: req.body.note } : undefined;
  emit('compare', { id: req.params.id });
  return cand;
});
route('POST', '/api/compare/:id/winner', (req) => {
  find(req.params.id).winnerId = req.body.candidateId || undefined;
  emit('compare', { id: req.params.id });
  return { ok: true };
});
route('POST', '/api/compare/:id/judge', (req) => {
  const c = find(req.params.id);
  c.status = 'judging';
  emit('compare', { id: c.id });
  setTimeout(() => {
    judge(c);
    c.status = 'done';
    emit('compare', { id: c.id });
  }, 2500);
  return { ok: true };
});

route('GET', '/api/compare/:id/candidates/:cid/files/:name', (req) => {
  const { name, cid } = req.params;
  const cand = comparisons.flatMap((c) => c.candidates).find((x) => x.id === cid);
  if (name === 'patch') {
    return PATCH;
  }
  if (name === 'verify') {
    return cand?.metrics.verify?.outputTail ?? 'No output.';
  }
  if (name === 'answer') {
    return `## Conclusion\n\nThe Monday timeouts come from the weekly export job competing with the invoice batch for the same database connections.\n\n## Evidence\n\n- Datadog: connection pool saturation every Monday between 06:00 and 07:30 UTC.\n- \`invoice-worker\` starts its batch at 06:00, and the export has no timeout of its own.\n\n## Next steps\n\n1. Move the batch to 04:00.\n2. Give the export its own pool.`;
  }
  const t = Date.now();
  return [
    { t: t - 4000, type: 'session', model: cand?.actualModel },
    { t: t - 3500, type: 'first-output', afterMs: 2400 },
    { t: t - 3000, type: 'tool', id: 't1', kind: 'read', title: 'Read src/refunds/refundService.ts' },
    { t: t - 2000, type: 'usage', inputTokens: 52_000, outputTokens: 4100 },
    { t: t - 1000, type: 'permission', title: 'git push origin', allowed: false },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
});
