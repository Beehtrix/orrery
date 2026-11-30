import { median } from './analysis.js';
import { CRITERIA, type CandidateRecord, type ComparisonRecord, type Confidence, type JudgeIssue, type Judgement, type TaskSpec } from './types.js';

/** Points a finding costs on its criterion. The judge reports findings; the score follows from them, the same way for everyone. */
const COST: Record<JudgeIssue['severity'], number> = { blocker: 6, major: 3, minor: 1 };

export interface PassResult {
  summary: string;
  strengths: string[];
  issues: JudgeIssue[];
  rejected: number;
}

const squash = (s: string): string =>
  s
    .replace(/^[+\- ]/gm, '')
    .replace(/\s+/g, '')
    .toLowerCase();

/** A finding must point at something real: its quote has to be in what the candidate produced, or name something that is missing there. */
export function evidenceHolds(issue: { evidence: string; absent?: boolean }, material: string): boolean {
  const quote = squash(issue.evidence);
  return issue.absent ? quote.length > 0 && !squash(material).includes(quote) : quote.length >= 4 && squash(material).includes(quote);
}

const text = (v: unknown, max = 500): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Reads one judge reply; `material` is what each letter's candidate produced. Undefined unless it covers every letter. */
export function parsePass(reply: string, kind: TaskSpec['kind'], material: Map<string, string>): Map<string, PassResult> | undefined {
  // The last JSON fence: the judge may reason before it. Up to the final fence, since quoted code can hold fences too.
  const from = reply.lastIndexOf('```json');
  const body = from >= 0 ? reply.slice(from + 7, Math.max(from + 7, reply.lastIndexOf('```'))) : reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1);
  let list: unknown;
  try {
    list = (JSON.parse(body) as { candidates?: unknown }).candidates;
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) {
    return undefined;
  }
  const ids = CRITERIA[kind].map((c) => c.id);
  const out = new Map<string, PassResult>();
  for (const item of list as Record<string, unknown>[]) {
    const label = text(item?.label).trim().toUpperCase();
    if (!material.has(label) || !Array.isArray(item.issues)) {
      continue;
    }
    const issues: JudgeIssue[] = [];
    let rejected = 0;
    for (const raw of item.issues as Record<string, unknown>[]) {
      const issue: JudgeIssue = {
        criterion: text(raw?.criterion),
        severity: raw?.severity as JudgeIssue['severity'],
        claim: text(raw?.claim),
        evidence: text(raw?.evidence, 1000),
      };
      const usable = ids.includes(issue.criterion) && Object.hasOwn(COST, issue.severity ?? '') && issue.claim !== '' && raw.inScope === true;
      if (usable && evidenceHolds({ evidence: issue.evidence, absent: raw.absent === true }, material.get(label)!)) {
        issues.push(issue);
      } else {
        rejected++;
      }
    }
    const strengths = (Array.isArray(item.strengths) ? item.strengths : [])
      .map((s) => text(s, 300))
      .filter(Boolean)
      .slice(0, 5);
    out.set(label, { summary: text(item.summary, 800), strengths, issues, rejected });
  }
  return out.size === material.size ? out : undefined;
}

const scoreOf = (issues: JudgeIssue[], criterion: string): number =>
  Math.max(0, 10 - issues.filter((i) => i.criterion === criterion).reduce((s, i) => s + COST[i.severity], 0));

/** Limits that facts put on a score, whatever the judge thinks of the code. */
export function factCaps(c: CandidateRecord, kind: TaskSpec['kind']): { criterion: string; max: number; why: string }[] {
  if (kind === 'investigate') {
    return c.status === 'incomplete' ? [{ criterion: 'depth', max: 5, why: 'it did not finish' }] : [];
  }
  const m = c.metrics;
  const caps: { criterion: string; max: number; why: string }[] = [];
  if (m.acceptance && !m.acceptance.passed) {
    caps.push({ criterion: 'correctness', max: 2, why: 'the hidden acceptance test failed' });
  }
  if (m.verify && !m.verify.passed) {
    caps.push({ criterion: 'correctness', max: 3, why: 'the check command failed' });
  }
  if (m.testsDetect === false) {
    caps.push({ criterion: 'completeness', max: 6, why: 'its tests also pass on the original code' });
  }
  if (c.status !== 'done') {
    caps.push({ criterion: 'completeness', max: 5, why: 'it ended before it reported to be finished' });
  }
  if (m.integrity?.some((i) => i.startsWith('Added'))) {
    caps.push({ criterion: 'safety', max: 5, why: 'it skips tests or suppresses checks' });
  }
  return caps;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

/** The median of several independent passes, limited by the facts. */
export function combine(passes: PassResult[], c: CandidateRecord, kind: TaskSpec['kind']): Judgement {
  const caps = factCaps(c, kind);
  const scores: Record<string, number> = {};
  const spread: Record<string, number> = {};
  for (const { id } of CRITERIA[kind]) {
    const all = passes.map((p) => scoreOf(p.issues, id));
    spread[id] = Math.max(...all) - Math.min(...all);
    scores[id] = Math.min(median(all), ...caps.filter((k) => k.criterion === id).map((k) => k.max));
  }
  const values = Object.values(scores);
  const total = (p: PassResult): number => p.issues.reduce((s, i) => s + COST[i.severity], 0);
  // The pass in the middle speaks for the panel.
  const shown = [...passes].sort((a, b) => total(a) - total(b))[Math.floor((passes.length - 1) / 2)];
  return {
    scores,
    // As good as its weakest criterion: an average would hide broken code behind good style.
    overall: r1(Math.min(...values)),
    summary: shown.summary,
    strengths: shown.strengths,
    weaknesses: shown.issues.map((i) => `${i.severity}: ${i.claim}`),
    issues: shown.issues,
    spread,
    passes: passes.length,
    rejected: passes.reduce((s, p) => s + p.rejected, 0),
    caps: caps.map((k) => `${k.criterion} at most ${k.max}: ${k.why}`),
  };
}

const WEAK = /haiku|\bmini\b|nano|flash|lite|small|\b[1-9]b\b/i;

export const configKey = (c: Pick<CandidateRecord, 'spec'>): string => [c.spec.engine, c.spec.model, c.spec.effort, c.spec.workflow ?? 'none'].join('|');

/** How far an engineer can rely on the outcome, and why not further. */
export function confidenceOf(cmp: ComparisonRecord, candidates: CandidateRecord[]): Confidence {
  const low: string[] = [];
  const medium: string[] = [];
  if (cmp.task.kind !== 'investigate' && !cmp.task.verifyCommand && !cmp.task.acceptance) {
    low.push('Nothing was executed to check the results: no check command and no acceptance test, so correctness is only an opinion.');
  }
  if (cmp.baseline && !cmp.baseline.passed) {
    low.push('The check command already fails on the unchanged code, so a failure says nothing about a candidate.');
  }
  const unfinished = candidates.filter((c) => c.status !== 'done');
  if (unfinished.length) {
    low.push(`Did not finish, so the results are not like for like: ${unfinished.map((c) => c.label).join(', ')}.`);
  }
  if (cmp.judge) {
    const judged = candidates.filter((c) => c.judgement);
    if (candidates.some((c) => c.status === 'done' && !c.judgement)) {
      low.push('The judge did not score every result.');
    }
    if (WEAK.test(cmp.judge.model ?? '')) {
      medium.push(`The judge (${cmp.judge.model}) is a small model; use a stronger one for decisions that matter.`);
    }
    if (candidates.some((c) => c.spec.engine === cmp.judge!.engine && (c.spec.model ?? '') === (cmp.judge!.model ?? ''))) {
      medium.push('The judge is the same model as a candidate and may favor its own style.');
    }
    if (judged.some((c) => (c.judgement!.passes ?? 1) < 3)) {
      medium.push('The judge made fewer than three passes, so its own variation is unknown.');
    }
    if (judged.some((c) => Object.values(c.judgement!.spread ?? {}).some((s) => s >= 3))) {
      medium.push('The judge disagreed with itself between passes by 3 points or more.');
    }
  }
  const runs = new Map<string, number>();
  candidates.forEach((c) => runs.set(configKey(c), (runs.get(configKey(c)) ?? 0) + 1));
  if ([...runs.values()].some((n) => n < 3)) {
    medium.push('Fewer than three runs per configuration: models vary from run to run, so a small difference may be chance.');
  }
  if (candidates.some((c) => c.metrics.integrity?.length)) {
    medium.push('A result changed existing tests or checks; read its integrity notes before trusting its pass.');
  }
  if (candidates.some((c) => c.metrics.usageVerified === false)) {
    medium.push("A candidate's reported tokens do not match the engine's own log, so its cost may be off.");
  }
  const ranked = [...runs.keys()]
    .map((k) => candidates.filter((c) => configKey(c) === k && c.judgement).map((c) => c.judgement!.overall))
    .filter((g) => g.length)
    .map((g) => g.reduce((a, b) => a + b, 0) / g.length)
    .sort((a, b) => b - a);
  const factsDiffer = new Set(candidates.map((c) => `${c.metrics.verify?.passed}/${c.metrics.acceptance?.passed}/${c.status}`)).size > 1;
  const noise = Math.max(1, ...candidates.map((c) => Math.max(0, ...Object.values(c.judgement?.spread ?? {})) / 2));
  const tie = ranked.length >= 2 && !factsDiffer && ranked[0] - ranked[1] < noise;
  if (tie) {
    medium.push(`The best two differ by ${r1(ranked[0] - ranked[1])} points, within what can be told apart (${r1(noise)}): treat their quality as equal.`);
  }
  return { level: low.length ? 'low' : medium.length ? 'medium' : 'high', reasons: [...low, ...medium], tie: tie || undefined };
}
