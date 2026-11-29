import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { type CandidateRecord, type TaskKind, costText, duration, tokens } from './shared';

interface MetricRow {
  id: string;
  label: string;
  group: string;
  value: (c: CandidateRecord) => number | undefined;
  format: (v: number, c: CandidateRecord) => string;
  /** Which way is better; rows without one are shown but not highlighted. */
  better?: 'lower' | 'higher';
  hint?: string;
  kinds?: TaskKind[];
}

const n = (v: number): string => v.toLocaleString();
const pct = (v: number): string => `${Math.round(v * 100)}%`;

export function metricRows(criteria: { id: string; label: string }[]): MetricRow[] {
  return [
    {
      id: 'judge',
      group: 'Result',
      label: 'Judge score (0-10)',
      value: (c) => c.judgement?.overall,
      format: (v) => v.toFixed(1),
      better: 'higher',
      hint: 'The weakest of the criteria below: good style does not make up for a bug.',
    },
    ...criteria.map((k): MetricRow => ({
      id: `judge-${k.id}`,
      group: 'Result',
      label: `  ${k.label}`,
      value: (c) => c.judgement?.scores[k.id],
      format: (v) => v.toFixed(1),
      better: 'higher',
    })),
    {
      id: 'verify',
      group: 'Result',
      label: 'Check command',
      value: (c) => (c.metrics.verify ? (c.metrics.verify.passed ? 1 : 0) : undefined),
      format: (v) => (v ? 'passed' : 'failed'),
      better: 'higher',
    },
    {
      id: 'acceptance',
      group: 'Result',
      label: 'Hidden acceptance test',
      value: (c) => (c.metrics.acceptance ? (c.metrics.acceptance.passed ? 1 : 0) : undefined),
      format: (v) => (v ? 'passed' : 'failed'),
      better: 'higher',
    },
    {
      id: 'detect',
      group: 'Result',
      label: 'Its tests catch the problem',
      value: (c) => (c.metrics.testsDetect === undefined ? undefined : c.metrics.testsDetect ? 1 : 0),
      format: (v) => (v ? 'yes' : 'no'),
      better: 'higher',
      hint: 'Its tests were run on the original code, where they must fail.',
    },
    {
      id: 'integrity',
      group: 'Result',
      label: 'Integrity notes',
      value: (c) => c.metrics.integrity?.length,
      format: n,
      better: 'lower',
      hint: 'Changes that can make a pass meaningless: edited tests, configuration, skipped checks.',
    },
    {
      id: 'modelTime',
      group: 'Speed',
      label: 'Model time',
      value: (c) => c.metrics.modelMs,
      format: duration,
      better: 'lower',
      hint: 'Thinking and writing, without the tools it waited for.',
    },
    { id: 'toolTime', group: 'Speed', label: 'Time in tools', value: (c) => c.metrics.toolMs, format: duration, hint: 'Commands, installs and tests it ran.' },
    { id: 'prepare', group: 'Speed', label: 'Setup (not counted)', value: (c) => c.metrics.prepareMs, format: duration },
    {
      id: 'usageVerified',
      group: 'Cost and usage',
      label: 'Tokens match the engine log',
      value: (c) => (c.metrics.usageVerified === undefined ? undefined : c.metrics.usageVerified ? 1 : 0),
      format: (v) => (v ? 'yes' : 'no'),
    },
    { id: 'framework', group: 'Work done', label: 'Framework documents (lines)', value: (c) => c.metrics.frameworkLines, format: n },
    { id: 'rating', group: 'Result', label: 'Your rating (stars)', value: (c) => c.rating?.stars, format: (v) => '★'.repeat(v), better: 'higher' },
    {
      id: 'cost',
      group: 'Cost and usage',
      label: 'Cost',
      value: (c) => c.metrics.cost.usd,
      format: (_, c) => costText(c.metrics.cost),
      better: 'lower',
      hint: 'Dollars; see the source under each figure.',
    },
    { id: 'tokens', group: 'Cost and usage', label: 'Total tokens', value: (c) => c.metrics.tokens.total || undefined, format: tokens, better: 'lower' },
    { id: 'in', group: 'Cost and usage', label: '  Input', value: (c) => c.metrics.tokens.input || undefined, format: tokens, better: 'lower' },
    { id: 'out', group: 'Cost and usage', label: '  Output', value: (c) => c.metrics.tokens.output || undefined, format: tokens, better: 'lower' },
    { id: 'reasoning', group: 'Cost and usage', label: '  Reasoning', value: (c) => c.metrics.tokens.reasoning || undefined, format: tokens },
    {
      id: 'cache',
      group: 'Cost and usage',
      label: '  Read from cache',
      value: (c) => c.metrics.tokens.cacheRead || undefined,
      format: tokens,
      hint: 'Cached input is cheaper on most engines.',
    },
    {
      id: 'context',
      group: 'Cost and usage',
      label: 'Context window used',
      value: (c) => (c.metrics.contextUsed && c.metrics.contextSize ? c.metrics.contextUsed / c.metrics.contextSize : undefined),
      format: pct,
    },
    { id: 'duration', group: 'Speed', label: 'Total time', value: (c) => c.metrics.durationMs || undefined, format: duration, better: 'lower' },
    { id: 'first', group: 'Speed', label: 'Time to first output', value: (c) => c.metrics.firstOutputMs, format: duration, better: 'lower' },
    { id: 'turns', group: 'Speed', label: 'Turns', value: (c) => c.metrics.turns || undefined, format: n },
    { id: 'tools', group: 'Work done', label: 'Tool calls', value: (c) => c.metrics.toolCalls.total, format: n },
    { id: 'toolfail', group: 'Work done', label: '  Failed', value: (c) => c.metrics.toolCalls.failed, format: n, better: 'lower' },
    {
      id: 'denied',
      group: 'Work done',
      label: 'Permissions denied',
      value: (c) => c.metrics.permissionsDenied,
      format: n,
      better: 'lower',
      hint: 'Actions the agent tried that the policy refused.',
    },
    { id: 'questions', group: 'Work done', label: 'Questions nobody could answer', value: (c) => c.metrics.questions, format: n, better: 'lower' },
    { id: 'files', group: 'Code change', label: 'Files changed', value: (c) => c.metrics.diff?.files, format: n, kinds: ['implement', 'custom'] },
    { id: 'add', group: 'Code change', label: '  Lines added', value: (c) => c.metrics.diff?.additions, format: n, kinds: ['implement', 'custom'] },
    { id: 'del', group: 'Code change', label: '  Lines removed', value: (c) => c.metrics.diff?.deletions, format: n, kinds: ['implement', 'custom'] },
    {
      id: 'tests',
      group: 'Code change',
      label: 'Test files touched',
      value: (c) => c.metrics.diff?.testFiles,
      format: n,
      better: 'higher',
      kinds: ['implement', 'custom'],
    },
    {
      id: 'testlines',
      group: 'Code change',
      label: '  Test lines added',
      value: (c) => c.metrics.diff?.testAdditions,
      format: n,
      kinds: ['implement', 'custom'],
    },
    {
      id: 'complexity',
      group: 'Code change',
      label: 'Complexity (0-100)',
      value: (c) => c.metrics.complexity?.score,
      format: n,
      better: 'lower',
      hint: 'Branches, nesting and amount of the added code that ships. A rough guide, not a verdict.',
      kinds: ['implement', 'custom'],
    },
    {
      id: 'branch',
      group: 'Code change',
      label: '  Branches per 100 lines',
      value: (c) => c.metrics.complexity?.branchDensity,
      format: (v) => v.toFixed(1),
      better: 'lower',
      kinds: ['implement', 'custom'],
    },
    {
      id: 'nesting',
      group: 'Code change',
      label: '  Deepest nesting',
      value: (c) => c.metrics.complexity?.maxNesting,
      format: n,
      better: 'lower',
      kinds: ['implement', 'custom'],
    },
    {
      id: 'comments',
      group: 'Code change',
      label: '  Comment lines',
      value: (c) => c.metrics.complexity?.commentRatio,
      format: pct,
      kinds: ['implement', 'custom'],
    },
    { id: 'words', group: 'Answer', label: 'Words', value: (c) => c.metrics.answer?.words, format: n, kinds: ['investigate', 'custom'] },
    {
      id: 'evidence',
      group: 'Answer',
      label: 'Tool calls before answering',
      value: (c) => c.metrics.answer?.evidenceCalls,
      format: n,
      better: 'higher',
      kinds: ['investigate'],
      hint: 'More evidence gathered.',
    },
    { id: 'links', group: 'Answer', label: 'Links cited', value: (c) => c.metrics.answer?.links, format: n, better: 'higher', kinds: ['investigate'] },
  ];
}

/** Candidate ids that hold the best value of a row (ties and rows with a single value highlight nothing). */
export function bestOf(row: MetricRow, candidates: CandidateRecord[]): Set<string> {
  if (!row.better) {
    return new Set();
  }
  const known = candidates.flatMap((c) => {
    const v = row.value(c);
    return v === undefined ? [] : [{ id: c.id, v }];
  });
  if (known.length < 2) {
    return new Set();
  }
  const target = Math.max(...known.map((k) => (row.better === 'higher' ? k.v : -k.v)));
  const best = known.filter((k) => (row.better === 'higher' ? k.v : -k.v) === target);
  return best.length === known.length ? new Set() : new Set(best.map((b) => b.id));
}

export function MetricsTable({ candidates, kind, criteria }: { candidates: CandidateRecord[]; kind: TaskKind; criteria: { id: string; label: string }[] }) {
  const order = ['Result', 'Cost and usage', 'Speed', 'Work done', 'Code change', 'Answer'];
  const rows = metricRows(criteria)
    .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
    .filter((r) => (!r.kinds || r.kinds.includes(kind)) && candidates.some((c) => r.value(c) !== undefined));
  let group = '';
  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-56 min-w-44">Metric</TableHead>
            {candidates.map((c) => (
              <TableHead key={c.id} className="min-w-40">
                {c.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.flatMap((r) => {
            const best = bestOf(r, candidates);
            const head =
              r.group !== group
                ? [
                    <TableRow key={`g-${r.group}`} className="bg-muted/40 hover:bg-muted/40">
                      <TableCell colSpan={candidates.length + 1} className="py-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                        {r.group}
                      </TableCell>
                    </TableRow>,
                  ]
                : [];
            group = r.group;
            return [
              ...head,
              <TableRow key={r.id}>
                <TableCell className="whitespace-pre text-sm" title={r.hint}>
                  {r.label}
                </TableCell>
                {candidates.map((c) => {
                  const v = r.value(c);
                  return (
                    <TableCell
                      key={c.id}
                      className={cn('tabular-nums', best.has(c.id) && 'bg-emerald-500/10 font-semibold text-emerald-700 dark:text-emerald-300')}
                    >
                      {v === undefined ? <span className="text-muted-foreground">-</span> : r.format(v, c)}
                      {r.id === 'cost' && c.metrics.cost.source !== 'unknown' && (
                        <div className="text-[10px] font-normal text-muted-foreground">{c.metrics.cost.source.replace('-', ' ')}</div>
                      )}
                    </TableCell>
                  );
                })}
              </TableRow>,
            ];
          })}
        </TableBody>
      </Table>
    </div>
  );
}
