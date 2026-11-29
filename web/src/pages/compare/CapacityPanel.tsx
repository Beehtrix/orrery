import { CheckCircle2Icon, CpuIcon, OctagonXIcon, TriangleAlertIcon } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { type CapacityPlan, type Strategy, mb } from './shared';

const VERDICT = {
  ok: { icon: CheckCircle2Icon, tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200', title: 'Your machine can take this' },
  warn: { icon: TriangleAlertIcon, tone: 'border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200', title: 'This will strain your machine' },
  block: { icon: OctagonXIcon, tone: 'border-rose-500/50 bg-rose-500/10 text-rose-900 dark:text-rose-200', title: 'Not enough capacity to run this at once' },
} as const;

/** A horizontal bar: what other programs hold, what the candidates would need, and what is left. */
function Meter({ label, total, used, needed, format }: { label: string; total: number; used: number; needed: number; format: (n: number) => string }) {
  const pct = (n: number): number => Math.max(0, Math.min(100, (n / total) * 100));
  const over = used + needed > total;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">
          {format(needed)} needed · {format(Math.max(0, total - used))} free of {format(total)}
        </span>
      </div>
      <div
        className="flex h-2.5 overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`${label}: ${format(needed)} needed of ${format(total - used)} free`}
      >
        <div className="bg-muted-foreground/40" style={{ width: `${pct(used)}%` }} title={`In use by other programs: ${format(used)}`} />
        <div
          className={cn(over ? 'bg-rose-500' : 'bg-sky-500')}
          style={{ width: `${Math.min(pct(needed), 100 - pct(used))}%` }}
          title={`Needed by the candidates: ${format(needed)}`}
        />
      </div>
    </div>
  );
}

export interface CapacityChoice {
  strategy: Strategy;
  concurrency?: number;
  /** The user accepted a strained machine. */
  confirmed: boolean;
}

/**
 * What the machine can take, as advice and a hard stop: the verdict, the numbers behind it, and the way to run the candidates
 * (all at once, one after another, or a few at a time).
 */
export function CapacityPanel({
  plan,
  loading,
  error,
  count,
  choice,
  onChoice,
}: {
  plan?: CapacityPlan;
  loading: boolean;
  error?: string;
  count: number;
  choice: CapacityChoice;
  onChoice: (c: CapacityChoice) => void;
}) {
  if (error) {
    return <div className="rounded-lg border border-rose-500/50 bg-rose-500/10 p-3 text-sm text-rose-900 dark:text-rose-200">{error}</div>;
  }
  if (!plan) {
    return (
      <div className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
        <Spinner className="size-4" /> Checking what your machine can take...
      </div>
    );
  }
  const v = VERDICT[plan.verdict];
  const Icon = v.icon;
  const h = plan.host;
  const usedMem = h.memTotalMb - h.memAvailableMb;
  const slots = Array.from({ length: count }, (_, i) => i + 1);
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <CpuIcon className="size-4 text-muted-foreground" /> Capacity
        {loading && <Spinner className="size-3" />}
        <span className="ml-auto text-xs font-normal text-muted-foreground">
          {h.cpuCores} cores · {mb(h.memTotalMb)}
          {h.limitedBy === 'container' ? ' (container limits)' : ''}
          {h.gpu ? ` · ${h.gpu.name}` : ''}
        </span>
      </div>
      <Meter label="Memory" total={h.memTotalMb} used={usedMem} needed={plan.needs.memMb} format={mb} />
      <Meter label="CPU" total={h.cpuCores} used={h.cpuCores * h.cpuBusy} needed={plan.needs.cpu} format={(n) => `${n.toFixed(1)} cores`} />
      <div className={cn('flex gap-2 rounded-md border p-2.5 text-sm', v.tone)}>
        <Icon className="mt-0.5 size-4 shrink-0" />
        <div className="flex flex-col gap-1">
          <span className="font-medium">{v.title}</span>
          {plan.reasons.map((r) => (
            <span key={r} className="text-xs">
              {r}
            </span>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">Run</span>
          <NativeSelect
            className="w-60"
            size="sm"
            value={choice.strategy}
            onChange={(e) => onChoice({ ...choice, strategy: e.target.value as Strategy, concurrency: undefined, confirmed: false })}
          >
            <option value="auto">Automatically ({plan.recommended <= 1 ? 'one after another' : `${plan.recommended} at a time`})</option>
            <option value="parallel">All {count} in parallel</option>
            <option value="sequential">One after another (safest)</option>
          </NativeSelect>
        </label>
        <label className="flex items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">At the same time</span>
          <NativeSelect
            className="w-40"
            size="sm"
            value={choice.concurrency ?? plan.concurrency}
            onChange={(e) => onChoice({ ...choice, concurrency: Number(e.target.value), confirmed: false })}
          >
            {slots.map((n) => (
              <option key={n} value={n}>
                {n}
                {n === plan.recommended ? ' (advised)' : n > plan.hardLimit ? ' (too many)' : n > plan.safeParallel ? ' (strained)' : ''}
              </option>
            ))}
          </NativeSelect>
        </label>
        {plan.verdict !== 'ok' && plan.recommended !== plan.requested && (
          <button
            data-slot="use-advised"
            type="button"
            className="text-xs font-medium text-sky-700 underline underline-offset-2 dark:text-sky-300"
            onClick={() => onChoice({ strategy: 'auto', concurrency: plan.recommended, confirmed: false })}
          >
            Use the advised {plan.recommended <= 1 ? 'one after another' : `${plan.recommended} at a time`}
          </button>
        )}
      </div>
      {plan.verdict === 'warn' && (
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={choice.confirmed} onCheckedChange={(c) => onChoice({ ...choice, confirmed: c === true })} className="mt-0.5" />
          <span>I understand this may slow down or freeze my machine, and want to run it anyway.</span>
        </label>
      )}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">How much each candidate is expected to use</summary>
        <ul className="mt-1 list-disc pl-5">
          {plan.loads.map((l) => (
            <li key={l.note}>
              {l.note}: about {mb(l.memMb)} and {l.cpu} core{l.cpu === 1 ? '' : 's'}
            </li>
          ))}
        </ul>
        <p className="mt-1">
          Estimates for a typical coding agent. Before each candidate starts, the app checks the real free memory and CPU again, and waits when they are short.
        </p>
      </details>
    </div>
  );
}
