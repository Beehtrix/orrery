import { CodeIcon, StarIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { getText, post } from '../../api';
import { Markdown } from '../../components/Markdown';
import { type CandidateRecord, type ComparisonRecord, CandidateStatusBadge, duration, isWorking, tokens, usd } from './shared';

const MAX_DIFF_LINES = 1200;

/** Loads one of a candidate's files once, when its tab is first shown. */
function useFile(
  comparisonId: string,
  candidateId: string,
  name: string,
  enabled: boolean,
  version: number,
): { text?: string; error?: string; loading: boolean } {
  const [state, setState] = useState<{ text?: string; error?: string; loading: boolean }>({ loading: false });
  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    getText(`/api/compare/${comparisonId}/candidates/${candidateId}/files/${name}`)
      .then((text) => {
        // A missing file answers with a JSON error object.
        const missing = text.startsWith('{"error"');
        if (!cancelled) {
          setState(missing ? { error: (JSON.parse(text) as { error: string }).error, loading: false } : { text, loading: false });
        }
      })
      .catch((e: Error) => !cancelled && setState({ error: e.message, loading: false }));
    return () => {
      cancelled = true;
    };
  }, [comparisonId, candidateId, name, enabled, version]);
  return state;
}

function Diff({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const lines = text.split('\n');
  const shown = all ? lines : lines.slice(0, MAX_DIFF_LINES);
  return (
    <div className="overflow-x-auto rounded-md border bg-muted/30 font-mono text-xs leading-5">
      {shown.map((l, i) => (
        <div
          key={i}
          className={cn(
            'px-2 whitespace-pre',
            l.startsWith('+') && !l.startsWith('+++') && 'bg-emerald-500/15',
            l.startsWith('-') && !l.startsWith('---') && 'bg-rose-500/15',
            l.startsWith('@@') && 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
            (l.startsWith('diff ') || l.startsWith('+++') || l.startsWith('---')) && 'font-semibold',
          )}
        >
          {l || ' '}
        </div>
      ))}
      {!all && lines.length > MAX_DIFF_LINES && (
        <div className="p-2">
          <Button size="xs" variant="outline" onClick={() => setAll(true)}>
            Show the remaining {lines.length - MAX_DIFF_LINES} lines
          </Button>
        </div>
      )}
    </div>
  );
}

function Stars({ value, onChange, disabled }: { value: number; onChange: (n: number) => void; disabled: boolean }) {
  return (
    <div className="flex" role="radiogroup" aria-label="Your rating">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          data-slot="star"
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={`${n} star${n === 1 ? '' : 's'}`}
          disabled={disabled}
          className="p-0.5 disabled:opacity-40"
          onClick={() => onChange(value === n ? 0 : n)}
        >
          <StarIcon className={cn('size-5', n <= value ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground')} />
        </button>
      ))}
    </div>
  );
}

function Rating({ comparisonId, c }: { comparisonId: string; c: CandidateRecord }) {
  const [note, setNote] = useState(c.rating?.note ?? '');
  const save = (stars: number, text = note): void => void post(`/api/compare/${comparisonId}/candidates/${c.id}/rating`, { stars, note: text });
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">Your rating</span>
        <Stars value={c.rating?.stars ?? 0} disabled={isWorking(c)} onChange={(n) => save(n)} />
      </div>
      <Textarea
        rows={2}
        value={note}
        maxLength={1000}
        placeholder="Your notes on this result"
        disabled={isWorking(c)}
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => c.rating && note !== (c.rating.note ?? '') && save(c.rating.stars, note)}
      />
    </div>
  );
}

function Column({ comparison, c, version }: { comparison: ComparisonRecord; c: CandidateRecord; version: number }) {
  const [tab, setTab] = useState(comparison.task.kind === 'investigate' ? 'answer' : 'changes');
  const patch = useFile(comparison.id, c.id, 'patch', tab === 'changes', version);
  const answer = useFile(comparison.id, c.id, 'answer', tab === 'answer', version);
  const verify = useFile(comparison.id, c.id, 'verify', tab === 'check', version);
  const events = useFile(comparison.id, c.id, 'events', tab === 'log', version);
  const j = c.judgement;
  const body = (f: { text?: string; error?: string; loading: boolean }, render: (t: string) => ReactNode, empty: string): ReactNode =>
    f.loading ? <Spinner /> : f.text ? render(f.text) : <p className="text-sm text-muted-foreground">{f.error ?? empty}</p>;
  return (
    <div className="flex min-w-80 flex-1 flex-col gap-3 rounded-xl border p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-semibold" title={c.label}>
          {c.label}
        </span>
        <CandidateStatusBadge status={c.status} />
      </div>
      {c.error && <p className="text-xs break-words text-destructive">{c.error}</p>}
      {c.summary && <p className="text-sm whitespace-pre-wrap">{c.summary}</p>}
      {j && (
        <div className="flex flex-col gap-1 rounded-md bg-muted/40 p-2.5 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Judge ({j.overall.toFixed(1)} / 10)</span>
          {j.summary && <p>{j.summary}</p>}
          {j.passes && (
            <p className="text-xs text-muted-foreground">
              Median of {j.passes} pass{j.passes === 1 ? '' : 'es'}
              {j.spread ? `, up to ${Math.max(...Object.values(j.spread))} points apart` : ''}
              {j.rejected ? `; ${j.rejected} finding(s) thrown out (no evidence, or outside the task)` : ''}
            </p>
          )}
          {j.caps?.map((x) => (
            <p key={x} className="text-xs text-amber-800 dark:text-amber-300">
              Limited by facts: {x}
            </p>
          ))}
          {j.strengths.length > 0 && (
            <ul className="list-disc pl-5 text-emerald-800 dark:text-emerald-300">
              {j.strengths.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          )}
          {j.weaknesses.length > 0 && (
            <ul className="list-disc pl-5 text-rose-800 dark:text-rose-300">
              {j.weaknesses.map((s, i) => (
                <li key={s}>
                  {s}
                  {j.issues?.[i]?.evidence && <code className="block text-xs break-all whitespace-pre-wrap opacity-80">{j.issues[i].evidence}</code>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {c.metrics.integrity?.map((x) => (
        <p key={x} className="text-xs text-amber-800 dark:text-amber-300">
          {x}
        </p>
      ))}
      {(c.metrics.phases?.length ?? 0) > 1 && (
        <ul className="text-xs text-muted-foreground">
          {c.metrics.phases!.map((p, i) => (
            <li key={i} className="flex justify-between gap-2 tabular-nums">
              <span>{p.name}</span>
              <span>
                {duration(p.ms)} · {tokens(p.tokens)} tokens · {usd(p.usd)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Rating comparisonId={comparison.id} c={c} key={`${c.id}-${c.rating?.stars ?? 0}`} />
      <Tabs value={tab} onValueChange={setTab} className="gap-3">
        <TabsList>
          {comparison.task.kind !== 'investigate' && <TabsTrigger value="changes">Changes</TabsTrigger>}
          {comparison.task.kind !== 'implement' && <TabsTrigger value="answer">Answer</TabsTrigger>}
          {(c.metrics.verify || c.metrics.acceptance) && <TabsTrigger value="check">Check</TabsTrigger>}
          <TabsTrigger value="log">Log</TabsTrigger>
        </TabsList>
        <TabsContent value="changes" className="flex flex-col gap-2">
          {c.metrics.diff && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline">{c.metrics.diff.files} files</Badge>
              <span className="text-emerald-700 dark:text-emerald-300">+{c.metrics.diff.additions}</span>
              <span className="text-rose-700 dark:text-rose-300">-{c.metrics.diff.deletions}</span>
              {c.branch && (
                <span className="truncate" title={c.branch}>
                  {c.branch}
                </span>
              )}
              {c.vscodeUrl && (
                <Button size="xs" variant="outline" asChild>
                  <a href={c.vscodeUrl}>
                    <CodeIcon /> Open in VS Code
                  </a>
                </Button>
              )}
            </div>
          )}
          {body(
            patch,
            (t) => (
              <Diff text={t} />
            ),
            isWorking(c) ? 'Not finished yet.' : 'No changes.',
          )}
        </TabsContent>
        <TabsContent value="answer">
          {body(
            answer,
            (t) => (
              <Markdown text={t} />
            ),
            isWorking(c) ? 'Not finished yet.' : 'No answer was recorded.',
          )}
        </TabsContent>
        <TabsContent value="check">
          {c.metrics.verify && (
            <p className="mb-2 text-xs text-muted-foreground">
              <code>{c.metrics.verify.command}</code>{' '}
              {c.metrics.verify.passed ? 'passed' : c.metrics.verify.timedOut ? 'timed out' : `failed (exit ${c.metrics.verify.exitCode})`}
            </p>
          )}
          {body(
            verify,
            (t) => (
              <pre className="max-h-96 overflow-auto rounded-md border bg-muted/30 p-2 text-xs whitespace-pre-wrap">{t}</pre>
            ),
            'No output.',
          )}
        </TabsContent>
        <TabsContent value="log">
          <p className="mb-2 text-xs text-muted-foreground">
            Everything recorded as it happened: usage readings from the engine, tool calls with timings, permission decisions and engine messages.
          </p>
          {body(
            events,
            (t) => (
              <pre className="max-h-96 overflow-auto rounded-md border bg-muted/30 p-2 text-[11px] whitespace-pre-wrap">{t}</pre>
            ),
            'No log yet.',
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The results next to each other: summary, judge verdict, your rating, and the changes, answer, check output and log of each. */
export function SideBySide({ comparison, candidates, version }: { comparison: ComparisonRecord; candidates: CandidateRecord[]; version: number }) {
  return (
    <div className="flex flex-col gap-3 lg:flex-row lg:overflow-x-auto">
      {candidates.map((c) => (
        <Column key={c.id} comparison={comparison} c={c} version={version} />
      ))}
    </div>
  );
}
