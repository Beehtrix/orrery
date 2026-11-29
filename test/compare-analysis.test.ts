import { describe, expect, it } from 'vitest';
import {
  addedLines,
  addedLinesInTests,
  answerMetrics,
  complexityOf,
  estimateCost,
  finalAnswer,
  isTestPath,
  median,
  parseNumstat,
  summarizeDiff,
} from '../server/compare/analysis';
import { blindLabels, candidatePrompt } from '../server/compare/prompts';
import { type TaskSpec } from '../server/compare/types';

describe('reading a diff', () => {
  it('parses git numstat, binary files and renames', () => {
    const text = ['10\t2\tsrc/a.ts', '-\t-\tlogo.png', '3\t0\tsrc/{old => new}/b.ts', '1\t1\told.ts => new.ts', 'not a line'].join('\n');
    expect(parseNumstat(text)).toEqual([
      { path: 'src/a.ts', additions: 10, deletions: 2 },
      { path: 'logo.png', additions: 0, deletions: 0 },
      { path: 'src/new/b.ts', additions: 3, deletions: 0 },
      { path: 'new.ts', additions: 1, deletions: 1 },
    ]);
  });

  it.each([
    ['test/runs.test.ts', true],
    ['src/__tests__/a.ts', true],
    ['pkg/foo_test.go', true],
    ['tests/test_api.py', true],
    ['src/Billing.Tests.cs', true],
    ['src/BillingTests.cs', true],
    ['src/latest.ts', false],
    ['README.md', false],
  ])('knows whether %s is a test file: %s', (file, expected) => {
    expect(isTestPath(file)).toBe(expected);
  });

  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,4 @@',
    ' keep',
    '+const a = 1;',
    '+if (a) {',
    '-removed',
    'diff --git a/test/a.test.ts b/test/a.test.ts',
    '--- /dev/null',
    '+++ b/test/a.test.ts',
    '@@ -0,0 +1,2 @@',
    '+it("works", () => {',
    '+});',
  ].join('\n');

  it('lists the lines a patch adds, without file headers', () => {
    expect(addedLines(patch)).toEqual(['const a = 1;', 'if (a) {', 'it("works", () => {', '});']);
  });

  it('counts the lines added to test files', () => {
    expect(addedLinesInTests(patch)).toBe(2);
  });

  it('summarises a diff', () => {
    const d = summarizeDiff(
      [
        { path: 'src/a.ts', additions: 5, deletions: 1 },
        { path: 'test/a.test.ts', additions: 20, deletions: 0 },
      ],
      new Set(['test/a.test.ts']),
      1234,
      false,
      20,
    );
    expect(d).toMatchObject({ files: 2, additions: 25, deletions: 1, newFiles: 1, testFiles: 1, testAdditions: 20, patchBytes: 1234 });
    expect(d.fileList[1].isTest).toBe(true);
  });
});

describe('complexity of added code', () => {
  it('scores flat code lower than deeply nested branching code', () => {
    const flat = ['const a = 1;', 'const b = 2;', 'export const sum = a + b;', 'export const twice = sum * 2;'];
    const nested = [
      'function f(x) {',
      '  if (x) {',
      '    for (const y of x) {',
      '      if (y && y.a || y.b) {',
      '        while (y.next) {',
      '          if (y.next.ok) {',
      '            y = y.next;',
      '          }',
      '        }',
      '      }',
      '    }',
      '  }',
      '}',
    ];
    const a = complexityOf(flat)!;
    const b = complexityOf(nested)!;
    expect(a.score).toBeLessThan(b.score);
    expect(a.maxNesting).toBe(0);
    expect(b.maxNesting).toBe(6);
    expect(b.branchDensity).toBeGreaterThan(a.branchDensity);
  });

  it('does not call a compact solution more complex than a longer one with more logic', () => {
    const compact = ['  if (text.length <= max) return text;', '  if (limit < 3) return "";', '  return text;'];
    const long = [
      '  if (a) {',
      '    return 1;',
      '  }',
      '  if (b) {',
      '    return 2;',
      '  }',
      '  if (c) {',
      '    return 3;',
      '  }',
      ...Array.from({ length: 10 }, () => '  // words'),
    ];
    expect(complexityOf(compact)!.score).toBeLessThan(complexityOf(long)!.score);
  });

  it('measures the comment share and ignores blank lines', () => {
    const m = complexityOf(['// explains', '', 'const a = 1;', '/* more */', 'const b = 2;'])!;
    expect(m.commentRatio).toBe(0.5);
  });

  it('has nothing to say about an empty change', () => {
    expect(complexityOf([])).toBeUndefined();
    expect(complexityOf(['', '  '])).toBeUndefined();
  });

  it('copes with tabs', () => {
    expect(complexityOf(['if (a) {', '\tif (b) {', '\t\tgo();', '\t}', '}'])!.maxNesting).toBe(2);
  });
});

describe('the answer of an investigation', () => {
  const t = (role: 'agent' | 'tool' | 'user', text: string) => ({ role, text, ts: 0 });

  it('takes what the agent said after its last tool call', () => {
    const transcript = [
      t('agent', 'Let me look.'),
      t('tool', 'search'),
      t('agent', 'Found it.'),
      t('tool', 'read'),
      t('agent', '## Conclusion'),
      t('agent', 'It is the cache.'),
    ];
    expect(finalAnswer(transcript)).toBe('## Conclusion\n\nIt is the cache.');
  });

  it('falls back to the last message when the agent ended on a tool call', () => {
    expect(finalAnswer([t('agent', 'Done: it is the cache.'), t('tool', 'report_status')])).toBe('Done: it is the cache.');
  });

  it('ignores questions nobody answered', () => {
    expect(finalAnswer([t('tool', 'x'), t('agent', '**Question:** which one?')])).toBe('');
  });

  it('measures the answer', () => {
    const m = answerMetrics('See [docs](https://a.example/x) and https://b.example.\n```sql\nselect 1\n```\nDone', 7);
    expect(m).toMatchObject({ words: 9, codeBlocks: 1, links: 2, evidenceCalls: 7 });
  });
});

describe('cost', () => {
  it('estimates dollars from the tokens and the price given', () => {
    const tokens = { input: 2_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, reasoning: 100_000 };
    expect(estimateCost(tokens, { inputPerM: 3, outputPerM: 15 })).toEqual({ source: 'estimated', usd: 6 + 7.5 });
  });

  it('does not invent a cost without a price or tokens', () => {
    expect(estimateCost({ input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 })).toEqual({ source: 'unknown' });
    expect(estimateCost({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, { inputPerM: 1, outputPerM: 1 })).toEqual({ source: 'unknown' });
  });

  it('takes the median', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

const task: TaskSpec = { kind: 'implement', title: 'Add retries', prompt: 'Retry three times.', repo: 'api', servers: [] };

describe('prompts', () => {
  it('tells every candidate not to push, open pull requests or ask questions', () => {
    const text = candidatePrompt(task, { branch: 'compare/x-1', baseBranch: 'main' });
    expect(text).toContain('Do NOT push');
    expect(text).toContain('nobody can answer questions');
    expect(text).toContain('compare/x-1');
    expect(text).toContain('Retry three times.');
  });

  it('asks an investigation for evidence and forbids changes', () => {
    const text = candidatePrompt({ ...task, kind: 'investigate', repo: undefined }, {});
    expect(text).toContain('never change anything');
    expect(text).toContain('evidence');
  });

  it('gives the same task text to every model: the prompt does not depend on who runs it', () => {
    expect(candidatePrompt(task, { branch: 'b', baseBranch: 'main' })).toBe(candidatePrompt(task, { branch: 'b', baseBranch: 'main' }));
  });

  it('shuffles the judge letters but always hands out each letter once', () => {
    const order = blindLabels(5, () => 0.3);
    expect([...order].sort()).toEqual(['A', 'B', 'C', 'D', 'E']);
    const other = blindLabels(5, () => 0.9);
    expect(other).not.toEqual(order);
  });
});
