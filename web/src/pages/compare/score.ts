import type { CandidateRecord, TaskKind } from '../../../../server/compare/types';

/** What a candidate is scored on; every dimension runs from 0 (worst) to 100 (best). */
export const DIMENSIONS = [
  { id: 'quality', label: 'Quality', hint: "The judge's score of the result, from 0 to 10." },
  {
    id: 'accuracy',
    label: 'Accuracy',
    hint: 'Your check command and hidden test pass (implementation; 70 when its own tests prove nothing), or the answer cites evidence it gathered (investigation).',
  },
  { id: 'human', label: 'Your rating', hint: 'The stars you gave. Left out for candidates you did not rate.' },
  { id: 'cost', label: 'Cost', hint: 'Twice as expensive scores half.' },
  { id: 'speed', label: 'Speed', hint: 'Time the model itself took, without the installs and tests it waited for. Twice as long scores half.' },
  { id: 'simplicity', label: 'Simplicity', hint: 'Less complex added code scores higher (heuristic).' },
  { id: 'reliability', label: 'Reliability', hint: 'Finished, few failed tool calls, no denied permissions, no unanswered questions.' },
] as const;

export type DimensionId = (typeof DIMENSIONS)[number]['id'];
export type Weights = Record<DimensionId, number>;

export const PRESETS: { id: string; label: string; weights: Weights }[] = [
  { id: 'balanced', label: 'Balanced', weights: { quality: 3, accuracy: 3, human: 2, cost: 2, speed: 1, simplicity: 1, reliability: 1 } },
  { id: 'quality', label: 'Quality first', weights: { quality: 5, accuracy: 4, human: 3, cost: 0.5, speed: 0.5, simplicity: 1, reliability: 1 } },
  { id: 'budget', label: 'Lowest cost', weights: { quality: 2, accuracy: 2, human: 1, cost: 5, speed: 1, simplicity: 1, reliability: 1 } },
  { id: 'speed', label: 'Fastest', weights: { quality: 2, accuracy: 2, human: 1, cost: 1, speed: 5, simplicity: 0.5, reliability: 1 } },
];

export interface DimensionScore {
  /** 0 to 100, or undefined when this candidate has nothing to be scored on here. */
  score?: number;
}

export interface Scored {
  candidate: CandidateRecord;
  dims: Record<DimensionId, number | undefined>;
  overall?: number;
  rank?: number;
}

export type Award = 'overall' | 'quality' | 'cheapest' | 'fastest' | 'value';

export interface Scoreboard {
  rows: Scored[];
  awards: Partial<Record<Award, string>>;
}

/** Only results that were finished compete: an unfinished one is cheap and fast because it left the work out. */
const finished = (c: CandidateRecord): boolean => c.status === 'done';

/** Code that fails its checks is not a candidate for anything: cheap and fast do not make up for broken. */
const broken = (c: CandidateRecord): boolean => [c.metrics.verify, c.metrics.acceptance].some((v) => v && !v.passed);
const BROKEN_MAX = 40;

/** Overall scores closer than this are a tie, not a ranking. */
export const TIE_MARGIN = 5;

/**
 * 100 for the lowest value, and in proportion for the others: twice the cost is 50, and a 5% difference stays a 5% difference.
 * `floor` is the size below which differences do not matter.
 */
function proportional(values: (number | undefined)[], floor: number): (number | undefined)[] {
  const known = values.filter((v): v is number => v !== undefined && Number.isFinite(v));
  const best = Math.max(Math.min(...known), floor);
  return values.map((v) => (v === undefined || !Number.isFinite(v) ? undefined : Math.round((best / Math.max(v, floor)) * 100)));
}

export function reliabilityOf(c: CandidateRecord): number {
  if (c.status !== 'done') {
    return 0;
  }
  const m = c.metrics;
  const failRate = m.toolCalls.total ? m.toolCalls.failed / m.toolCalls.total : 0;
  const reminders = (m.phases ?? []).filter((p) => p.name === 'reminder').length;
  return Math.max(0, Math.round(100 - Math.min(60, failRate * 100) - Math.min(20, m.permissionsDenied * 10) - Math.min(20, m.questions * 10) - reminders * 15));
}

function accuracyOf(c: CandidateRecord, kind: TaskKind): number | undefined {
  const m = c.metrics;
  const checks = [m.verify, m.acceptance].filter((v) => v !== undefined);
  if (checks.length) {
    return checks.every((v) => v.passed) ? (m.testsDetect === false ? 70 : 100) : 0;
  }
  if (kind === 'investigate' && m.answer) {
    // No tests exist for an answer: the evidence it gathered is the only objective sign.
    return Math.min(100, m.answer.evidenceCalls * 12 + (m.answer.links ? 20 : 0));
  }
  return undefined;
}

/** Scores every candidate against the others with your weights, and names who won each award. */
export function scoreCandidates(candidates: CandidateRecord[], kind: TaskKind, weights: Weights): Scoreboard {
  const done = candidates.filter(finished);
  const modelTime = (c: CandidateRecord): number | undefined => c.metrics.modelMs || c.metrics.durationMs || undefined;
  const cost = proportional(
    done.map((c) => c.metrics.cost.usd),
    0.01,
  );
  const speed = proportional(done.map(modelTime), 5000);
  const simplicity = proportional(
    done.map((c) => c.metrics.complexity?.score),
    20,
  );
  const rows: Scored[] = done.map((c, i) => ({
    candidate: c,
    dims: {
      quality: c.judgement ? Math.round(c.judgement.overall * 10) : undefined,
      accuracy: accuracyOf(c, kind),
      human: c.rating ? Math.round(((c.rating.stars - 1) / 4) * 100) : undefined,
      cost: cost[i],
      speed: speed[i],
      simplicity: kind === 'investigate' ? undefined : simplicity[i],
      reliability: reliabilityOf(c),
    },
  }));
  for (const row of rows) {
    // A dimension a candidate cannot be scored on is left out of its average, not counted as zero.
    let sum = 0;
    let total = 0;
    for (const d of DIMENSIONS) {
      const s = row.dims[d.id];
      const w = weights[d.id];
      if (s !== undefined && w > 0) {
        sum += s * w;
        total += w;
      }
    }
    const mean = total ? Math.round((sum / total) * 10) / 10 : undefined;
    row.overall = mean !== undefined && broken(row.candidate) ? Math.min(mean, BROKEN_MAX) : mean;
  }
  const ranked = rows.filter((r) => r.overall !== undefined).sort((a, b) => b.overall! - a.overall!);
  ranked.forEach((r, i) => (r.rank = i + 1));

  const modelTimeOf = (r: Scored): number | undefined => modelTime(r.candidate);
  const winner = (): string | undefined => {
    const [first, second] = ranked;
    const tied = first && second && !broken(second.candidate) && first.overall! - second.overall! < TIE_MARGIN;
    return first && !broken(first.candidate) && !tied ? first.candidate.id : undefined;
  };
  const best = (pick: (r: Scored) => number | undefined, lower: boolean): string | undefined => {
    const withValue = rows.filter((r) => pick(r) !== undefined && !broken(r.candidate));
    if (withValue.length < 2) {
      return undefined;
    }
    const values = withValue.map((r) => pick(r)!);
    const top = lower ? Math.min(...values) : Math.max(...values);
    const holders = withValue.filter((r) => pick(r) === top);
    // Shared by several, it distinguishes nobody.
    return holders.length === 1 ? holders[0].candidate.id : undefined;
  };
  return {
    rows,
    awards: {
      overall: winner(),
      quality: best((r) => r.candidate.judgement?.overall, false),
      cheapest: best((r) => r.candidate.metrics.cost.usd, true),
      fastest: best(modelTimeOf, true),
      value: best(
        (r) => (r.candidate.judgement && r.candidate.metrics.cost.usd ? r.candidate.judgement.overall / r.candidate.metrics.cost.usd : undefined),
        false,
      ),
    },
  };
}

export const AWARD_LABELS: Record<Award, string> = {
  overall: 'Best overall',
  quality: 'Highest quality',
  cheapest: 'Cheapest',
  fastest: 'Fastest',
  value: 'Best value',
};

export interface Range {
  mean: number;
  min: number;
  max: number;
}

export interface RunGroup {
  key: string;
  label: string;
  runs: number;
  done: number;
  checked: number;
  passed: number;
  judge?: Range;
  cost?: Range;
  time?: Range;
}

/** Candidates of the same engine, model, effort and framework, as one line. */
export function groupRuns(candidates: CandidateRecord[]): RunGroup[] {
  const groups = new Map<string, CandidateRecord[]>();
  for (const c of candidates) {
    const key = [c.spec.engine, c.spec.model, c.spec.effort, c.spec.workflow ?? 'none'].join('|');
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const range = (values: (number | undefined)[]): Range | undefined => {
    const v = values.filter((x): x is number => x !== undefined);
    return v.length ? { mean: v.reduce((a, b) => a + b, 0) / v.length, min: Math.min(...v), max: Math.max(...v) } : undefined;
  };
  return [...groups].map(([key, list]) => {
    const checks = list.filter((c) => c.metrics.verify || c.metrics.acceptance);
    const done = list.filter((c) => c.status === 'done');
    return {
      key,
      label: list[0].label.replace(/ #\d+$/, ''),
      runs: list.length,
      done: done.length,
      checked: checks.length,
      passed: checks.filter((c) => [c.metrics.verify, c.metrics.acceptance].every((v) => !v || v.passed)).length,
      judge: range(list.map((c) => c.judgement?.overall)),
      cost: range(done.map((c) => c.metrics.cost.usd)),
      time: range(done.map((c) => c.metrics.modelMs)),
    };
  });
}
