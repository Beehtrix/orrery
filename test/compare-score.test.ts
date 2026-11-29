import { describe, expect, it } from 'vitest';
import { type CandidateRecord, emptyMetrics } from '../server/compare/types';
import { PRESETS, groupRuns, reliabilityOf, scoreCandidates } from '../web/src/pages/compare/score';
import { bestOf, metricRows } from '../web/src/pages/compare/MetricsTable';

function candidate(
  id: string,
  over: { quality?: number; usd?: number; ms?: number; passed?: boolean; complexity?: number; stars?: number; status?: CandidateRecord['status'] },
): CandidateRecord {
  const metrics = emptyMetrics();
  metrics.durationMs = over.ms ?? 60_000;
  metrics.cost = over.usd === undefined ? { source: 'unknown' } : { source: 'reported', usd: over.usd };
  if (over.passed !== undefined) {
    metrics.verify = { command: 'npm test', exitCode: over.passed ? 0 : 1, passed: over.passed, durationMs: 1, timedOut: false, outputTail: '' };
  }
  if (over.complexity !== undefined) {
    metrics.complexity = { branchDensity: 1, maxNesting: 1, longestLine: 80, commentRatio: 0, score: over.complexity };
  }
  return {
    id,
    comparisonId: 'c',
    position: 0,
    spec: { engine: 'claude' },
    label: id,
    status: over.status ?? 'done',
    engineLabel: 'x',
    metrics,
    judgement: over.quality === undefined ? undefined : { scores: {}, overall: over.quality, summary: '', strengths: [], weaknesses: [] },
    rating: over.stars ? { stars: over.stars } : undefined,
    updatedAt: 0,
  };
}

const quality = PRESETS.find((p) => p.id === 'quality')!.weights;
const budget = PRESETS.find((p) => p.id === 'budget')!.weights;

describe('scoring candidates', () => {
  const premium = candidate('premium', { quality: 9, usd: 3, ms: 400_000, passed: true, complexity: 20 });
  const cheap = candidate('cheap', { quality: 6, usd: 0.2, ms: 120_000, passed: true, complexity: 25 });

  it('lets your priorities pick the winner', () => {
    expect(scoreCandidates([premium, cheap], 'implement', quality).awards.overall).toBe('premium');
    expect(scoreCandidates([premium, cheap], 'implement', budget).awards.overall).toBe('cheap');
  });

  it('names who is cheapest, fastest and highest quality', () => {
    const { awards } = scoreCandidates([premium, cheap], 'implement', quality);
    expect(awards).toMatchObject({ quality: 'premium', cheapest: 'cheap', fastest: 'cheap' });
  });

  it('finds the best value: judged quality per dollar', () => {
    expect(scoreCandidates([premium, cheap], 'implement', quality).awards.value).toBe('cheap');
  });

  it('ranks from 1', () => {
    const rows = scoreCandidates([premium, cheap], 'implement', quality).rows;
    expect(rows.map((r) => [r.candidate.id, r.rank])).toEqual([
      ['premium', 1],
      ['cheap', 2],
    ]);
  });

  it('does not count a dimension a candidate cannot be scored on as zero', () => {
    // No cost is known for "free": it is judged on the rest, not punished or rewarded for it
    const free = candidate('free', { quality: 8, passed: true, complexity: 20 });
    const { rows } = scoreCandidates([free, cheap], 'implement', budget);
    expect(rows.find((r) => r.candidate.id === 'free')!.dims.cost).toBeUndefined();
    expect(rows.find((r) => r.candidate.id === 'free')!.overall).toBeGreaterThan(60);
  });

  it('treats failing checks as zero accuracy', () => {
    const broken = candidate('broken', { quality: 9, usd: 1, passed: false, complexity: 10 });
    const rows = scoreCandidates([broken, premium], 'implement', quality).rows;
    expect(rows.find((r) => r.candidate.id === 'broken')!.dims.accuracy).toBe(0);
    expect(scoreCandidates([broken, premium], 'implement', quality).awards.overall).toBe('premium');
  });

  it('uses your stars only for candidates you rated', () => {
    const rated = candidate('rated', { quality: 7, usd: 1, stars: 5 });
    const unrated = candidate('unrated', { quality: 7, usd: 1 });
    const rows = scoreCandidates([rated, unrated], 'implement', quality).rows;
    expect(rows.find((r) => r.candidate.id === 'rated')!.dims.human).toBe(100);
    expect(rows.find((r) => r.candidate.id === 'unrated')!.dims.human).toBeUndefined();
  });

  it('leaves out candidates that did not finish', () => {
    const failed = candidate('failed', { quality: 10, status: 'failed' });
    expect(scoreCandidates([premium, cheap, failed], 'implement', quality).rows.map((r) => r.candidate.id)).toEqual(['premium', 'cheap']);
  });

  it('gives candidates that tie on a measure the same score', () => {
    const a = candidate('a', { usd: 1 });
    const b = candidate('b', { usd: 1 });
    expect(scoreCandidates([a, b], 'implement', budget).rows.map((r) => r.dims.cost)).toEqual([100, 100]);
  });

  it('scores an investigation on the evidence it gathered when no tests exist', () => {
    const researched = candidate('researched', { quality: 7 });
    researched.metrics.answer = { chars: 900, words: 150, codeBlocks: 0, links: 2, evidenceCalls: 6 };
    const guessed = candidate('guessed', { quality: 7 });
    guessed.metrics.answer = { chars: 900, words: 150, codeBlocks: 0, links: 0, evidenceCalls: 0 };
    const rows = scoreCandidates([researched, guessed], 'investigate', quality).rows;
    expect(rows.find((r) => r.candidate.id === 'researched')!.dims.accuracy).toBeGreaterThan(rows.find((r) => r.candidate.id === 'guessed')!.dims.accuracy!);
    // Code complexity means nothing for an answer
    expect(rows[0].dims.simplicity).toBeUndefined();
  });
});

describe('proportion', () => {
  const scored = (a: Parameters<typeof candidate>[1], b: Parameters<typeof candidate>[1]) =>
    scoreCandidates([candidate('a', a), candidate('b', b)], 'implement', budget).rows.map((r) => r.dims);

  it('does not blow a small difference up to 0 against 100', () => {
    expect(scored({ complexity: 40 }, { complexity: 38 }).map((d) => d.simplicity)).toEqual([95, 100]);
    expect(scored({ usd: 0.24 }, { usd: 0.12 }).map((d) => d.cost)).toEqual([50, 100]);
  });

  it('measures speed by the time of the model, not by the installs it waited for', () => {
    const slowInstall = candidate('a', { ms: 900_000 });
    slowInstall.metrics.modelMs = 60_000;
    const fastInstall = candidate('b', { ms: 130_000 });
    fastInstall.metrics.modelMs = 120_000;
    const board = scoreCandidates([slowInstall, fastInstall], 'implement', budget);
    expect(board.rows.map((r) => r.dims.speed)).toEqual([100, 50]);
    expect(board.awards.fastest).toBe('a');
  });

  it('crowns nobody when the best are too close', () => {
    const same = { quality: 8, usd: 1, passed: true, complexity: 20 };
    expect(scoreCandidates([candidate('a', same), candidate('b', same)], 'implement', quality).awards.overall).toBeUndefined();
  });

  it('does not rank an unfinished candidate, however cheap and fast', () => {
    const rows = scoreCandidates([candidate('a', { usd: 1 }), candidate('b', { usd: 0.01, status: 'incomplete' })], 'implement', budget).rows;
    expect(rows.map((r) => r.candidate.id)).toEqual(['a']);
  });

  it('gives no award that is shared', () => {
    const a = scoreCandidates([candidate('a', { quality: 8, usd: 1 }), candidate('b', { quality: 8, usd: 2 })], 'implement', budget).awards;
    expect(a.quality).toBeUndefined();
    expect(a.cheapest).toBe('a');
  });

  it('lets nothing that fails its checks win, whatever it costs', () => {
    const works = candidate('works', { quality: 6, usd: 5, ms: 900_000, passed: true, complexity: 90 });
    const fails = candidate('fails', { quality: 9, usd: 0.01, ms: 1000, passed: false, complexity: 1 });
    const cheaper = candidate('cheaper', { quality: 6, usd: 4, ms: 800_000, passed: true, complexity: 90 });
    for (const p of PRESETS) {
      const { awards, rows } = scoreCandidates([works, fails, cheaper], 'implement', p.weights);
      expect(Object.values(awards)).not.toContain('fails');
      expect(rows.find((r) => r.candidate.id === 'fails')!.overall).toBeLessThanOrEqual(40);
    }
    expect(scoreCandidates([fails], 'implement', budget).awards.overall).toBeUndefined();
  });

  it('puts repeated runs together', () => {
    const [g] = groupRuns([candidate('a', { quality: 8, passed: true }), candidate('b', { quality: 6, passed: false })]);
    expect(g).toMatchObject({ runs: 2, done: 2, checked: 2, passed: 1, judge: { mean: 7, min: 6, max: 8 } });
  });
});

describe('reliability', () => {
  it('drops with failed tools, denied permissions and unanswered questions', () => {
    const clean = candidate('clean', {});
    const messy = candidate('messy', {});
    messy.metrics.toolCalls = { total: 10, failed: 5, byKind: {} };
    messy.metrics.permissionsDenied = 2;
    messy.metrics.questions = 1;
    expect(reliabilityOf(clean)).toBe(100);
    expect(reliabilityOf(messy)).toBeLessThan(40);
  });

  it('is zero for a candidate that produced nothing', () => {
    expect(reliabilityOf(candidate('x', { status: 'failed' }))).toBe(0);
  });
});

describe('the metrics table', () => {
  const rows = metricRows([{ id: 'correctness', label: 'Correctness' }]);
  const row = (id: string) => rows.find((r) => r.id === id)!;

  it('highlights the lowest cost and the highest judge score', () => {
    const a = candidate('a', { usd: 2, quality: 5 });
    const b = candidate('b', { usd: 1, quality: 8 });
    expect([...bestOf(row('cost'), [a, b])]).toEqual(['b']);
    expect([...bestOf(row('judge'), [a, b])]).toEqual(['b']);
  });

  it('highlights nothing on a tie or when only one has a value', () => {
    expect(bestOf(row('cost'), [candidate('a', { usd: 1 }), candidate('b', { usd: 1 })]).size).toBe(0);
    expect(bestOf(row('cost'), [candidate('a', { usd: 1 }), candidate('b', {})]).size).toBe(0);
  });

  it('does not rank rows that have no better direction', () => {
    expect(bestOf(row('files'), [candidate('a', {}), candidate('b', {})]).size).toBe(0);
  });
});
