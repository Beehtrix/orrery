import { CoinsIcon, RefreshCwIcon, XIcon } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useLoad } from '../api';

export interface Totals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  premiumRequests: number;
  aiCredits: number;
  costUsd: number;
}

export interface UsageSummary {
  since: string;
  sessions: number;
  totals: Totals & { premiumRequestsUsd: number };
  models: (Totals & { model: string; name: string })[];
  days: { day: string; tokens: number; costUsd: number }[];
}

const tokens = (n: number): string =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
const usd = (n: number): string => n.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Top bar button showing Copilot token consumption and cost for the current month. */
export function UsageWidget() {
  const [open, setOpen] = useState(false);
  const usage = useLoad<UsageSummary>('/api/usage');
  const t = usage.data?.totals;
  const maxDay = Math.max(0.01, ...(usage.data?.days ?? []).map((d) => d.costUsd));
  const toggle = (): void => {
    if (!open) {
      usage.reload();
    }
    setOpen(!open);
  };
  return (
    <div className="relative">
      <Button variant="outline" size="sm" className="h-7 rounded-full" onClick={toggle} aria-expanded={open} aria-label="Usage this month">
        <CoinsIcon />
        {t ? usd(t.costUsd) : 'Usage'}
      </Button>
      {open && (
        <div className="absolute top-full right-0 z-50 mt-2 w-96 rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <div className="text-sm font-semibold">Copilot usage</div>
              <div className="text-xs text-muted-foreground">
                Since {usage.data ? new Date(usage.data.since).toLocaleDateString(undefined, { timeZone: 'UTC', month: 'long', day: 'numeric' }) : 'the 1st'}{' '}
                (UTC)
                {usage.data && ` · ${usage.data.sessions} sessions`}
              </div>
            </div>
            <div className="flex gap-1">
              <Button variant="ghost" size="icon-sm" aria-label="Refresh" onClick={usage.reload} disabled={usage.loading}>
                {usage.loading ? <Spinner /> : <RefreshCwIcon />}
              </Button>
              <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={() => setOpen(false)}>
                <XIcon />
              </Button>
            </div>
          </div>
          {usage.error && <div className="text-sm text-destructive">{usage.error}</div>}
          {!t && !usage.error && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Loading...
            </div>
          )}
          {t && (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-2">
                <Stat label="Estimated cost" value={usd(t.costUsd)} hint={`${t.aiCredits.toFixed(1)} AI credits`} />
                <Stat label="Premium requests" value={t.premiumRequests.toFixed(0)} hint={`${usd(t.premiumRequestsUsd)} at list price`} />
                <Stat label="Total tokens" value={tokens(t.inputTokens + t.outputTokens)} hint={`${t.calls} model calls`} />
                <Stat label="Output tokens" value={tokens(t.outputTokens)} hint={`${tokens(t.reasoningTokens)} reasoning`} />
                <Stat label="Input tokens" value={tokens(t.inputTokens)} hint={`${tokens(t.inputTokens - t.cacheReadTokens - t.cacheWriteTokens)} uncached`} />
                <Stat label="Cache" value={tokens(t.cacheReadTokens)} hint={`read · ${tokens(t.cacheWriteTokens)} written`} />
              </div>
              {usage.data!.days.length > 0 && (
                <div>
                  <div className="mb-1 text-xs font-medium text-muted-foreground">Daily cost</div>
                  <div className="flex h-16 items-end gap-0.5">
                    {usage.data!.days.map((d) => (
                      <div
                        key={d.day}
                        className="flex-1 rounded-sm bg-primary/70 hover:bg-primary"
                        style={{ height: `${Math.max(4, (d.costUsd / maxDay) * 100)}%` }}
                        title={`${d.day}: ${usd(d.costUsd)} · ${tokens(d.tokens)} tokens`}
                      />
                    ))}
                  </div>
                </div>
              )}
              {usage.data!.models.length > 0 && (
                <table className="w-full text-xs">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="pb-1 text-left font-medium">Model</th>
                      <th className="pb-1 text-right font-medium">Tokens</th>
                      <th className="pb-1 text-right font-medium">Req.</th>
                      <th className="pb-1 text-right font-medium">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.data!.models.map((m) => (
                      <tr key={m.model} className="border-t">
                        <td className="truncate py-1 pr-2">{m.name}</td>
                        <td className="py-1 text-right tabular-nums">{tokens(m.inputTokens + m.outputTokens)}</td>
                        <td className="py-1 text-right tabular-nums">{m.premiumRequests.toFixed(0)}</td>
                        <td className="py-1 text-right tabular-nums">{usd(m.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="text-[11px] text-muted-foreground">
                From the Copilot CLI session logs of this host (agent runs and chats). Cost is estimated at $0.01 per AI credit; your GitHub bill may differ
                (included allowances, org plans).
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md border bg-muted/30 px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-base font-semibold tabular-nums">{value}</div>
      {hint && <div className="truncate text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  );
}
