import type { ChatMessage } from '../runs/run.js';
import type { AnswerMetrics, ComplexityMetrics, CostInfo, DiffMetrics, TokenCounts } from './types.js';

const TEST_PATH = [
  /(^|\/)(tests?|__tests__|specs?|e2e)\//i,
  /\.(test|spec)\.[a-z0-9]+$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(go|py|rb)$/i,
  /tests?\.(cs|java|kt)$/i,
];

export const isTestPath = (p: string): boolean => TEST_PATH.some((re) => re.test(p));

export interface NumstatEntry {
  path: string;
  additions: number;
  deletions: number;
}

/** `git diff --numstat` output; binary files (shown as "-") count no lines and a rename keeps its new path. */
export function parseNumstat(text: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const line of text.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) {
      continue;
    }
    // "src/{old => new}/a.ts" and "old.ts => new.ts"
    const path = m[3]
      .replace(/\{[^}]*? => ([^}]*)\}/g, '$1')
      .replace(/^.* => /, '')
      .replace(/\/\//g, '/');
    entries.push({ path, additions: m[1] === '-' ? 0 : Number(m[1]), deletions: m[2] === '-' ? 0 : Number(m[2]) });
  }
  return entries;
}

/** The lines a patch adds, without the file headers. */
export function addedLines(patch: string): string[] {
  const lines: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      lines.push(line.slice(1));
    }
  }
  return lines;
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!\w+\s*\()|--|<!--|;;)/;
const BRANCH = /\b(if|else\s+if|elif|for|foreach|while|case|catch|switch|when|unless)\b|&&|\|\||\?\?|\?(?![.?])[^:]*:/g;

/** Language-neutral complexity of what a change adds. It is a heuristic to compare candidates, not a code quality verdict. */
export function complexityOf(added: string[]): ComplexityMetrics | undefined {
  const code = added.filter((l) => l.trim() !== '');
  if (!code.length) {
    return undefined;
  }
  const comments = code.filter((l) => COMMENT_LINE.test(l)).length;
  const body = code.filter((l) => !COMMENT_LINE.test(l));
  const lines = body.length || 1;
  const branches = body.reduce((sum, l) => sum + (l.match(BRANCH)?.length ?? 0), 0);
  const indents = body.map((l) => {
    const lead = /^[ \t]*/.exec(l)![0];
    return { tabs: (lead.match(/\t/g) ?? []).length, spaces: lead.replace(/\t/g, '').length };
  });
  const spaceCounts = indents.map((i) => i.spaces).filter((s) => s > 0);
  const unit = spaceCounts.length ? Math.min(8, Math.max(2, Math.min(...spaceCounts))) : 2;
  const maxNesting = Math.max(0, ...indents.map((i) => i.tabs + Math.floor(i.spaces / unit)));
  const longestLine = Math.max(...code.map((l) => l.length));
  const branchDensity = Math.round((branches / lines) * 1000) / 10;
  // Branches in total, not per line: a compact solution must not look more complex than a long one with the same logic.
  const score = Math.round(100 * (0.6 * (1 - Math.exp(-branches / 20)) + 0.25 * Math.min(maxNesting / 8, 1) + 0.15 * (1 - Math.exp(-lines / 200))));
  return { branchDensity, maxNesting, longestLine, commentRatio: Math.round((comments / code.length) * 1000) / 1000, score };
}

export function summarizeDiff(numstat: NumstatEntry[], newPaths: Set<string>, patchBytes: number, patchTruncated: boolean, testAdded: number): DiffMetrics {
  return {
    files: numstat.length,
    additions: numstat.reduce((s, f) => s + f.additions, 0),
    deletions: numstat.reduce((s, f) => s + f.deletions, 0),
    newFiles: numstat.filter((f) => newPaths.has(f.path)).length,
    testFiles: numstat.filter((f) => isTestPath(f.path)).length,
    testAdditions: testAdded,
    patchBytes,
    patchTruncated,
    fileList: numstat.map((f) => ({ ...f, isTest: isTestPath(f.path) })),
  };
}

/** Added lines per file of a patch (to count the ones added to test files). */
export function addedLinesInTests(patch: string): number {
  let inTest = false;
  let count = 0;
  for (const line of patch.split('\n')) {
    const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (header) {
      inTest = isTestPath(header[1]);
    } else if (inTest && line.startsWith('+') && !line.startsWith('+++')) {
      count++;
    }
  }
  return count;
}

/** The closing answer of an investigation: the agent's text after its last tool call (or its last message). */
export function finalAnswer(transcript: ChatMessage[]): string {
  // A question to a human is not an answer.
  const said = (m: ChatMessage): boolean => m.role === 'agent' && !m.text.startsWith('**Question:**');
  const lastTool = transcript.map((m) => m.role).lastIndexOf('tool');
  const tail = transcript
    .slice(lastTool + 1)
    .filter(said)
    .map((m) => m.text.trim())
    .filter(Boolean);
  if (tail.length) {
    return tail.join('\n\n');
  }
  return [...transcript].reverse().find(said)?.text.trim() ?? '';
}

export function answerMetrics(text: string, evidenceCalls: number): AnswerMetrics {
  return {
    chars: text.length,
    words: text.split(/\s+/).filter(Boolean).length,
    codeBlocks: Math.floor((text.match(/^```/gm) ?? []).length / 2),
    links: (text.match(/\]\(https?:\/\/|https?:\/\/\S+/g) ?? []).length,
    evidenceCalls,
  };
}

/** Everything the model processed. Reasoning is part of the output, so it is not added again. */
export const totalTokens = (t: TokenCounts): number => t.input + t.output + t.cacheRead + t.cacheWrite;

/** Dollars from the tokens and the price the user gave (per million tokens). */
export function estimateCost(tokens: TokenCounts, price?: { inputPerM: number; outputPerM: number }): CostInfo {
  if (!price || (!tokens.input && !tokens.output)) {
    return { source: 'unknown' };
  }
  return { source: 'estimated', usd: ((tokens.input + tokens.cacheRead + tokens.cacheWrite) * price.inputPerM + tokens.output * price.outputPerM) / 1_000_000 };
}

/** Median of the candidates' values, to tell a cost that is out of line from one that is typical. */
export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) {
    return 0;
  }
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
