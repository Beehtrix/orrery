import { CrownIcon, SlidersHorizontalIcon } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { AWARD_LABELS, type Award, DIMENSIONS, PRESETS, type Scoreboard as ScoreboardData, type Weights } from './score';
import { type CandidateRecord, costText, duration } from './shared';

/** The dimensions as bars, so a candidate's strengths and weak spots show at a glance. */
function DimensionBars({ dims, weights }: { dims: Record<string, number | undefined>; weights: Weights }) {
  return (
    <div className="flex flex-col gap-1">
      {DIMENSIONS.filter((d) => weights[d.id as keyof Weights] > 0).map((d) => {
        const v = dims[d.id];
        return (
          <div key={d.id} className="flex items-center gap-2 text-xs" title={d.hint}>
            <span className="w-20 shrink-0 text-muted-foreground">{d.label}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
              {v !== undefined && (
                <div className={cn('h-full rounded-full', v >= 70 ? 'bg-emerald-500' : v >= 40 ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${v}%` }} />
              )}
            </div>
            <span className="w-8 shrink-0 text-right tabular-nums text-muted-foreground">{v ?? '-'}</span>
          </div>
        );
      })}
    </div>
  );
}

export function Scoreboard({
  board,
  weights,
  onWeights,
  winnerId,
  onPick,
  canPick,
}: {
  board: ScoreboardData;
  weights: Weights;
  onWeights: (w: Weights) => void;
  winnerId?: string;
  onPick: (id: string | null) => void;
  canPick: boolean;
}) {
  const [tuning, setTuning] = useState(false);
  const ranked = [...board.rows].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
  const awardsOf = (c: CandidateRecord): Award[] => (Object.entries(board.awards) as [Award, string][]).filter(([, id]) => id === c.id).map(([a]) => a);
  const preset = PRESETS.find((p) => DIMENSIONS.every((d) => p.weights[d.id] === weights[d.id]));
  return (
    <section className="flex flex-col gap-3" aria-label="Scoreboard">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Which one is best for you?</h2>
          {ranked.length > 1 && !board.awards.overall && (
            <p className="text-sm font-medium">
              No single winner: the confidence is low, the best results are within 5 points of each other, or they did not pass their checks.
            </p>
          )}
          <p className="text-sm text-muted-foreground">Scores combine what matters to you. Change the weights and the ranking follows.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {PRESETS.map((p) => (
            <Button key={p.id} size="sm" variant={preset?.id === p.id ? 'default' : 'outline'} onClick={() => onWeights(p.weights)}>
              {p.label}
            </Button>
          ))}
          <Button size="sm" variant={tuning ? 'secondary' : 'outline'} onClick={() => setTuning(!tuning)} aria-expanded={tuning}>
            <SlidersHorizontalIcon /> Weights
          </Button>
        </div>
      </div>
      {tuning && (
        <div className="grid gap-x-6 gap-y-2 rounded-lg border p-3 md:grid-cols-2">
          {DIMENSIONS.map((d) => (
            <label key={d.id} className="flex items-center gap-3 text-sm" title={d.hint}>
              <span className="w-24 shrink-0">{d.label}</span>
              <input
                type="range"
                min={0}
                max={5}
                step={0.5}
                value={weights[d.id]}
                className="flex-1 accent-primary"
                aria-label={`${d.label} weight`}
                onChange={(e) => onWeights({ ...weights, [d.id]: Number(e.target.value) })}
              />
              <span className="w-8 text-right tabular-nums text-muted-foreground">{weights[d.id]}</span>
            </label>
          ))}
          <p className="text-xs text-muted-foreground md:col-span-2">
            0 leaves a dimension out. A candidate that cannot be scored on one (no cost reported, no tests) is judged on the rest.
          </p>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {ranked.map((r) => {
          const c = r.candidate;
          const awards = awardsOf(c);
          return (
            <div
              key={c.id}
              className={cn(
                'flex flex-col gap-3 rounded-xl border p-4',
                board.awards.overall === c.id && 'border-emerald-500/60 bg-emerald-500/5',
                winnerId === c.id && 'ring-2 ring-primary',
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col">
                  <span className="flex items-center gap-1.5 font-semibold">
                    {board.awards.overall === c.id && <CrownIcon className="size-4 shrink-0 text-amber-500" />}
                    <span className="truncate" title={c.label}>
                      {c.label}
                    </span>
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {c.actualModel && c.actualModel !== c.spec.model ? `ran ${c.actualModel}` : c.engineLabel}
                  </span>
                </div>
                <div className="flex shrink-0 flex-col items-end">
                  <span className="text-2xl font-semibold tabular-nums">{r.overall !== undefined ? r.overall.toFixed(0) : '-'}</span>
                  <span className="text-[10px] text-muted-foreground uppercase">of 100</span>
                </div>
              </div>
              {awards.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {awards.map((a) => (
                    <Badge key={a} variant={a === 'overall' ? 'success' : 'info'}>
                      {AWARD_LABELS[a]}
                    </Badge>
                  ))}
                </div>
              )}
              <DimensionBars dims={r.dims} weights={weights} />
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {costText(c.metrics.cost)} · {duration(c.metrics.durationMs)}
                </span>
                {canPick && (
                  <Button size="xs" variant={winnerId === c.id ? 'default' : 'outline'} onClick={() => onPick(winnerId === c.id ? null : c.id)}>
                    {winnerId === c.id ? 'Your pick' : 'Pick this one'}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
