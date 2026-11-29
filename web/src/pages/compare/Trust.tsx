import { ShieldAlertIcon, ShieldCheckIcon, ShieldQuestionIcon } from 'lucide-react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { groupRuns } from './score';
import { type ComparisonView, duration, usd } from './shared';

const LEVEL = {
  high: { icon: ShieldCheckIcon, title: 'High confidence', tone: 'border-emerald-500/40 bg-emerald-500/10' },
  medium: { icon: ShieldQuestionIcon, title: 'Medium confidence: read the limits below', tone: 'border-amber-500/50 bg-amber-500/10' },
  low: { icon: ShieldAlertIcon, title: 'Low confidence: do not choose a model from this result alone', tone: 'border-rose-500/50 bg-rose-500/10' },
} as const;

/** How far the outcome can be relied on, and every reason why not further. */
export function ConfidencePanel({ c }: { c: ComparisonView }) {
  const conf = c.confidence ?? {
    level: 'low' as const,
    reasons: ['Made by an earlier version, which did not check that the candidates finished, that their code passes, or what the judge claims. Run it again.'],
  };
  const { icon: Icon, title, tone } = LEVEL[conf.level];
  return (
    <div className={cn('flex gap-3 rounded-lg border p-3 text-sm', tone)}>
      <Icon className="mt-0.5 size-5 shrink-0" />
      <div className="flex flex-col gap-1">
        <span className="font-medium">{title}</span>
        {conf.reasons.length > 0 && (
          <ul className="list-disc pl-4 text-xs">
            {conf.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Runs of the same engine, model, effort and framework together: what is typical, and how much it varies. */
export function GroupTable({ c }: { c: ComparisonView }) {
  const groups = groupRuns(c.candidates);
  if (groups.every((g) => g.runs === 1)) {
    return null;
  }
  const range = (r: { mean: number; min: number; max: number } | undefined, f: (n: number) => string): string =>
    r ? `${f(r.mean)} (${f(r.min)} to ${f(r.max)})` : '-';
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">By configuration</h2>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              {['Configuration', 'Finished', 'Checks passed', 'Judge: mean (range)', 'Cost: mean (range)', 'Model time: mean (range)'].map((h) => (
                <TableHead key={h}>{h}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {groups.map((g) => (
              <TableRow key={g.key} className="tabular-nums">
                <TableCell>{g.label}</TableCell>
                <TableCell>
                  {g.done} of {g.runs}
                </TableCell>
                <TableCell>{g.checked ? `${g.passed} of ${g.checked}` : '-'}</TableCell>
                <TableCell>{range(g.judge, (n) => n.toFixed(1))}</TableCell>
                <TableCell>{range(g.cost, usd)}</TableCell>
                <TableCell>{range(g.time, duration)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
