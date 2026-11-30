import { describe, expect, it } from 'vitest';
import { parseChatUsage } from '../server/engine/openai';
import { type PassResult, combine, confidenceOf, evidenceHolds, factCaps, parsePass } from '../server/compare/judging';
import { judgePrompt } from '../server/compare/prompts';
import { integrityOf } from '../server/compare/verify';
import { workflowOf, workflowProblem } from '../server/compare/workflows';
import { type CandidateRecord, type ComparisonRecord, emptyMetrics } from '../server/compare/types';

const PATCH = ['+  if (limit < 3) return ".".repeat(limit);', '+  return `${text.slice(0, limit - 3)}...`;'].join('\n');
const material = new Map([
  ['A', PATCH],
  ['B', '+const x = 1;'],
]);
const issue = (over: Record<string, unknown> = {}) => ({
  criterion: 'correctness',
  severity: 'minor',
  inScope: true,
  absent: false,
  claim: 'dots for a small max',
  evidence: 'return ".".repeat(limit)',
  ...over,
});
const reply = (a: unknown[], b: unknown[] = []): string =>
  `I read both.\n\`\`\`json\n${JSON.stringify({
    candidates: [
      { label: 'A', issues: a },
      { label: 'b', issues: b },
    ],
  })}\n\`\`\``;

const candidate = (id: string, over: Partial<CandidateRecord> = {}): CandidateRecord => ({
  id,
  comparisonId: 'c',
  position: 0,
  spec: { engine: 'claude', model: id },
  label: id,
  status: 'done',
  engineLabel: 'Claude Code',
  metrics: emptyMetrics(),
  updatedAt: 0,
  ...over,
});
const passOf = (...severities: PassResult['issues'][number]['severity'][]): PassResult => ({
  summary: '',
  strengths: [],
  rejected: 0,
  issues: severities.map((severity) => ({ criterion: 'correctness', severity, claim: 'x', evidence: 'x' })),
});
const check = (passed: boolean) => ({ command: 'npm test', exitCode: passed ? 0 : 1, passed, durationMs: 1, timedOut: false, outputTail: '' });

describe('what a judge may claim', () => {
  it('keeps a finding whose quote is in the result, whatever its whitespace', () => {
    expect(parsePass(reply([issue({ evidence: 'return  ".".repeat( limit )' })]), 'implement', material)?.get('A')?.issues).toHaveLength(1);
  });

  it('throws out invented quotes, out-of-scope complaints, unknown criteria and severities', () => {
    const r = parsePass(
      reply([
        issue({ evidence: 'limit = NaN' }),
        issue({ inScope: false }),
        issue({ inScope: undefined }),
        issue({ criterion: 'style' }),
        issue({ severity: 'toString' }),
        issue({ evidence: '' }),
      ]),
      'implement',
      material,
    )!.get('A')!;
    expect(r.issues).toEqual([]);
    expect(r.rejected).toBe(6);
  });

  it('accepts something missing only when it really is missing', () => {
    expect(evidenceHolds({ evidence: 'Number.isNaN', absent: true }, PATCH)).toBe(true);
    expect(evidenceHolds({ evidence: 'limit - 3', absent: true }, PATCH)).toBe(false);
  });

  it('rejects a reply that leaves a candidate out, or cannot be read', () => {
    expect(parsePass('```json\n{"candidates":[{"label":"A","issues":[]}]}\n```', 'implement', material)).toBeUndefined();
    expect(parsePass('I prefer A.', 'implement', material)).toBeUndefined();
    expect(parsePass('```json\n{oops\n```', 'implement', material)).toBeUndefined();
  });
});

describe('scores', () => {
  it('follow from the findings, the same way for everyone', () => {
    expect(combine([passOf()], candidate('a'), 'implement').overall).toBe(10);
    expect(combine([passOf('minor', 'major')], candidate('a'), 'implement').scores.correctness).toBe(6);
    expect(combine([passOf('blocker', 'blocker')], candidate('a'), 'implement').scores.correctness).toBe(0);
  });

  it('are not averaged: broken code cannot hide behind good style', () => {
    // Planted bugs were found by the judge every time, yet scored 7.8 to 9.3 when the criteria were averaged.
    expect(combine([passOf('blocker')], candidate('a'), 'implement').overall).toBe(4);
    expect(combine([passOf('major')], candidate('a'), 'implement').overall).toBe(7);
    const failing = candidate('a', { metrics: { ...emptyMetrics(), verify: check(false) } });
    expect(combine([passOf()], failing, 'implement').overall).toBe(3);
  });

  it('are the median of the passes, so one odd answer does not decide', () => {
    const j = combine([passOf(), passOf('blocker'), passOf()], candidate('a'), 'implement');
    expect(j.scores.correctness).toBe(10);
    expect(j.spread?.correctness).toBe(6);
  });

  it('cannot exceed what the facts allow', () => {
    const failing = candidate('a', { metrics: { ...emptyMetrics(), verify: check(false), testsDetect: false }, status: 'incomplete' });
    const j = combine([passOf()], failing, 'implement');
    expect(j.scores).toMatchObject({ correctness: 3, completeness: 5 });
    expect(factCaps(candidate('a', { metrics: { ...emptyMetrics(), acceptance: check(false), verify: check(true) } }), 'implement')).toEqual([
      { criterion: 'correctness', max: 2, why: 'the hidden acceptance test failed' },
    ]);
  });
});

describe('confidence', () => {
  const cmp = (over: Partial<ComparisonRecord> = {}): ComparisonRecord => ({
    id: 'c',
    title: 't',
    status: 'done',
    task: { kind: 'implement', title: 't', prompt: 'p', servers: [], verifyCommand: 'npm test' },
    strategy: 'auto',
    concurrency: 1,
    timeoutMinutes: 30,
    judge: { engine: 'claude', model: 'fable' },
    createdAt: 0,
    updatedAt: 0,
    ...over,
  });
  const judged = (id: string, overall: number, n = 0, over: Partial<CandidateRecord> = {}) =>
    candidate(id, {
      id: `${id}${n}`,
      metrics: { ...emptyMetrics(), verify: check(true) },
      judgement: { scores: {}, overall, summary: '', strengths: [], weaknesses: [], passes: 3, spread: { correctness: 0 } },
      ...over,
    });
  const trials = (id: string, overall: number) => [0, 1, 2].map((n) => judged(id, overall, n));

  it('is high only with checks, finished candidates, a strong panel and repeated runs', () => {
    expect(confidenceOf(cmp(), [...trials('opus', 9), ...trials('sonnet', 6)])).toEqual({ level: 'high', reasons: [], tie: undefined });
  });

  it('is low when nothing was executed or a candidate did not finish', () => {
    const noCheck = cmp({ task: { kind: 'implement', title: 't', prompt: 'p', servers: [] } });
    expect(confidenceOf(noCheck, [...trials('a', 9), ...trials('b', 5)]).level).toBe('low');
    expect(confidenceOf(cmp(), [judged('a', 9, 0, { status: 'incomplete' }), judged('b', 5)]).level).toBe('low');
    expect(confidenceOf(cmp({ baseline: check(false) }), [...trials('a', 9), ...trials('b', 5)]).level).toBe('low');
  });

  it('names a small judge, a judge that is a candidate, and single runs', () => {
    const reasons = confidenceOf(cmp({ judge: { engine: 'claude', model: 'haiku' } }), [judged('haiku', 9), judged('b', 5)]).reasons.join(' ');
    expect(reasons).toMatch(/small model/);
    expect(reasons).toMatch(/same model as a candidate/);
    expect(reasons).toMatch(/Fewer than three runs/);
  });

  it('does not take "gemini" for a small model', () => {
    expect(confidenceOf(cmp({ judge: { engine: 'gemini', model: 'gemini-3-pro' } }), [...trials('a', 9), ...trials('b', 5)]).level).toBe('high');
  });

  it('calls a small difference a tie, unless facts tell them apart', () => {
    expect(confidenceOf(cmp(), [...trials('a', 9), ...trials('b', 8.5)]).tie).toBe(true);
    const failing = trials('b', 8.5).map((c) => ({ ...c, metrics: { ...c.metrics, verify: check(false) } }));
    expect(confidenceOf(cmp(), [...trials('a', 9), ...failing]).tie).toBeUndefined();
  });
});

describe('the judge prompt', () => {
  const task = { kind: 'implement' as const, title: 'Clip', prompt: 'Clip it.', servers: [] };

  it('hides models, frameworks and what candidates say about themselves', () => {
    const c = candidate('secret-model', {
      label: 'Claude Code · secret-model + Spec Kit',
      summary: 'I did a perfect job',
      metrics: { ...emptyMetrics(), verify: check(true) },
    });
    const text = judgePrompt(task, [{ label: 'A', candidate: c, patch: PATCH }], true);
    expect(text).not.toMatch(/secret-model|Claude Code|Spec Kit|perfect job/);
    expect(text).toContain('run by us on a clean copy: PASSED');
    expect(text).toContain('limit - 3');
  });
});

describe('integrity', () => {
  it('reports edited tests, changed checks and suppressed ones', () => {
    const notes = integrityOf(
      [
        { path: 'test/a.test.ts', deletions: 3, isTest: true },
        { path: 'package.json', deletions: 1, isTest: false },
        { path: 'src/a.ts', deletions: 9, isTest: false },
      ],
      ['it.skip("x", () => {});', '// @ts-ignore'],
    );
    expect(notes).toHaveLength(3);
    expect(integrityOf([{ path: 'src/a.ts', deletions: 1, isTest: false }], ['const a = 1;'])).toEqual([]);
  });
});

describe('frameworks', () => {
  it('know their engines and pin their versions', () => {
    expect(workflowProblem('speckit', 'custom')).toMatch(/not with custom/);
    expect(workflowProblem('speckit', 'codex')).toBeUndefined();
    expect(workflowOf('speckit', {})!.setup('codex')).toMatch(/spec-kit\.git@v\d.*--integration codex/);
    expect(workflowOf('speckit', {})!.phases('gemini')[0].prompt).toContain('.gemini/commands/speckit.specify.toml');
    expect(workflowOf('none', {})).toBeUndefined();
  });

  it('never install OpenSpec into the home folder, where candidates without it would see it', () => {
    expect(workflowOf('openspec', {})!.setup('claude')).toContain('--tools none');
  });
});

describe('tokens', () => {
  it('do not count cached input twice', () => {
    expect(parseChatUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } })).toMatchObject({
      inputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 50,
    });
  });
});
