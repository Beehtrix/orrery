import { ExternalLinkIcon, SquareIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { post } from '../../api';
import { type CandidateRecord, CandidateStatusBadge, costText, duration, isWorking, tokens } from './shared';

/** Re-renders every second while something runs, so elapsed times tick. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-[10px] text-muted-foreground uppercase">{label}</span>
      <span className="text-sm font-medium tabular-nums">{value}</span>
    </div>
  );
}

/** One card per candidate while the comparison runs: its state and what has been recorded so far. */
export function Progress({ comparisonId, candidates, navigate }: { comparisonId: string; candidates: CandidateRecord[]; navigate: (p: string) => void }) {
  const working = candidates.some(isWorking);
  const now = useNow(working);
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {candidates.map((c) => {
        const m = c.metrics;
        const elapsed = isWorking(c) && c.startedAt ? now - c.startedAt : m.durationMs;
        return (
          <div key={c.id} className="flex flex-col gap-3 rounded-xl border p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-col">
                <span className="truncate font-semibold" title={c.label}>
                  {c.label}
                </span>
                <span className="truncate text-xs text-muted-foreground">{c.engineLabel}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {['preparing', 'running', 'verifying'].includes(c.status) && <Spinner className="size-3.5" />}
                <CandidateStatusBadge status={c.status} />
              </div>
            </div>
            {c.status === 'queued' && <p className="text-xs text-muted-foreground">{c.waiting ?? 'Waiting for its turn.'}</p>}
            {c.error && <p className="text-xs break-words text-destructive">{c.error}</p>}
            <div className="grid grid-cols-4 gap-2">
              <Stat label="Time" value={c.startedAt || m.durationMs ? duration(elapsed) : '-'} />
              <Stat label="Tokens" value={m.tokens.total ? tokens(m.tokens.total) : '-'} />
              <Stat label="Cost" value={m.cost.source === 'unknown' ? '-' : costText(m.cost)} />
              <Stat label="Tools" value={String(m.toolCalls.total)} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs text-muted-foreground">
                {c.waiting && c.status !== 'queued' ? c.waiting : (c.actualModel ?? c.spec.model ?? '')}
              </span>
              <div className="flex gap-1.5">
                {c.runId && (
                  <Button size="xs" variant="outline" onClick={() => navigate(`/runs/${c.runId}`)}>
                    <ExternalLinkIcon /> Watch
                  </Button>
                )}
                {isWorking(c) && (
                  <Button size="xs" variant="outline" onClick={() => void post(`/api/compare/${comparisonId}/candidates/${c.id}/stop`)}>
                    <SquareIcon /> Stop
                  </Button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
