import { ArrowLeftIcon, DownloadIcon, GaugeIcon, GitCompareArrowsIcon, PlusIcon, RefreshCwIcon, SquareIcon, Trash2Icon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EmptyState, PageHeader } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { del, post, timeAgo, useEvents, useLoad } from '../api';
import { LimitsDialog } from './compare/LimitsDialog';
import { MetricsTable } from './compare/MetricsTable';
import { NewComparison, type Prefill } from './compare/NewComparison';
import { Progress } from './compare/Progress';
import { SideBySide } from './compare/SideBySide';
import { Scoreboard } from './compare/Scoreboard';
import { downloadText, reportMarkdown } from './compare/exportReport';
import { ConfidencePanel, GroupTable } from './compare/Trust';
import { PRESETS, type Scoreboard as ScoreboardData, type Weights, scoreCandidates } from './compare/score';
import {
  type CandidateRecord,
  type CompareMeta,
  type ComparisonRecord,
  type ComparisonView,
  ComparisonStatusBadge,
  TASK_LABELS,
  costText,
  duration,
  isWorking,
  usd,
} from './compare/shared';

type ListItem = ComparisonRecord & { candidates: CandidateRecord[] };

const WEIGHTS_KEY = 'orrery:compare-weights';

/** A result that cannot be relied on names no winners: a crown says more than the warning next to it. */
function trusted(c: ComparisonView, board: ScoreboardData): ScoreboardData {
  return (c.confidence?.level ?? 'low') === 'low' ? { ...board, awards: {} } : board;
}

function useWeights(): [Weights, (w: Weights) => void] {
  const [weights, setWeights] = useState<Weights>(() => {
    try {
      return { ...PRESETS[0].weights, ...(JSON.parse(localStorage.getItem(WEIGHTS_KEY) ?? 'null') as Partial<Weights>) };
    } catch {
      return PRESETS[0].weights;
    }
  });
  return [
    weights,
    (w) => {
      setWeights(w);
      localStorage.setItem(WEIGHTS_KEY, JSON.stringify(w));
    },
  ];
}

function List({ navigate, onNew }: { navigate: (p: string) => void; onNew: () => void }) {
  const list = useLoad<ListItem[]>('/api/compare');
  useEvents('compare', () => list.reload());
  const items = list.data ?? [];
  return (
    <>
      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error}</AlertDescription>
        </Alert>
      )}
      {list.data && items.length === 0 && (
        <EmptyState
          icon={<GitCompareArrowsIcon />}
          title="No comparisons yet"
          description="Pick a task, such as a work item, a question or a prompt, and the engines and models to try. They work on it side by side, and you see which one is best."
          action={
            <Button onClick={onNew}>
              <PlusIcon /> New comparison
            </Button>
          }
        />
      )}
      <div className="flex flex-col gap-2">
        {items.map((c) => {
          const done = c.candidates.filter((x) => x.status === 'done').length;
          const cost = c.candidates.reduce((s, x) => s + (x.metrics.cost.usd ?? 0), 0);
          return (
            <button
              data-slot="comparison-row"
              key={c.id}
              type="button"
              onClick={() => navigate(`/compare/${c.id}`)}
              className="flex flex-col gap-2 rounded-xl border p-4 text-left transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{c.title}</span>
                <ComparisonStatusBadge status={c.status} />
                <Badge variant="outline">{TASK_LABELS[c.task.kind]}</Badge>
                <span className="ml-auto text-xs text-muted-foreground">{timeAgo(c.createdAt)}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {c.candidates.map((x) => (
                  <Badge key={x.id} variant={x.status === 'done' ? 'success' : x.status === 'failed' ? 'destructive' : 'secondary'} title={x.status}>
                    {x.label}
                  </Badge>
                ))}
              </div>
              <span className="text-xs text-muted-foreground">
                {done} of {c.candidates.length} finished{cost > 0 ? ` · ${usd(cost)} in total` : ''}
                {c.winnerId ? ` · your pick: ${c.candidates.find((x) => x.id === c.winnerId)?.label ?? ''}` : ''}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function Detail({ id, navigate }: { id: string; navigate: (p: string) => void }) {
  const load = useLoad<ComparisonView>(`/api/compare/${id}`);
  const meta = useLoad<CompareMeta>('/api/compare/meta');
  const [version, setVersion] = useState(0);
  const [weights, setWeights] = useWeights();
  const [error, setError] = useState<string>();
  useEvents('compare', (e) => {
    if ((e.data as { id?: string })?.id === id) {
      load.reload();
      setVersion((v) => v + 1);
    }
  });
  const c = load.data;
  const criteria = c ? (meta.data?.criteria[c.task.kind] ?? []) : [];
  const board = useMemo(() => (c ? trusted(c, scoreCandidates(c.candidates, c.task.kind, weights)) : undefined), [c, weights]);
  if (load.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{load.error}</AlertDescription>
      </Alert>
    );
  }
  if (!c || !board) {
    return <Spinner />;
  }
  const working = c.candidates.some(isWorking) || c.status === 'running' || c.status === 'judging';
  const finishedCount = c.candidates.filter((x) => x.status === 'done').length;
  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setError(undefined);
    try {
      await fn();
      load.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const total = c.candidates.reduce((s, x) => s + (x.metrics.cost.usd ?? 0), 0) + (c.judgeCost?.usd ?? 0);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {c.title} <ComparisonStatusBadge status={c.status} />
          </span>
        }
        description={`${TASK_LABELS[c.task.kind]}${c.task.repo ? ` in ${c.task.repo}` : ''} · started ${timeAgo(c.createdAt)} · ${c.candidates.length} candidates, ${c.concurrency} at a time${total > 0 ? ` · ${usd(total)} spent in total${c.judgeCost?.usd ? ` (${usd(c.judgeCost.usd)} for the judge)` : ''}` : ''}`}
        actions={
          <>
            <Button variant="outline" onClick={() => navigate('/compare')}>
              <ArrowLeftIcon /> All comparisons
            </Button>
            {working && (
              <Button variant="outline" onClick={() => void act(() => post(`/api/compare/${id}/stop`))}>
                <SquareIcon /> Stop all
              </Button>
            )}
            {!working && c.judge && finishedCount >= 2 && (
              <Button
                variant="outline"
                onClick={() => void act(() => post(`/api/compare/${id}/judge`, {}))}
                title="Score the results again with the same judge"
              >
                <RefreshCwIcon /> Judge again
              </Button>
            )}
            {finishedCount > 0 && (
              <Button
                variant="outline"
                onClick={() => downloadText(`comparison-${c.id}.md`, reportMarkdown(c, c.candidates, board, weights, criteria))}
                title="Download the report as Markdown"
              >
                <DownloadIcon /> Export
              </Button>
            )}
            {!working && (
              <Button
                variant="ghost"
                onClick={() => {
                  if (window.confirm('Delete this comparison with its logs and results? Branches in your repository stay.')) {
                    void act(async () => {
                      await del(`/api/compare/${id}`);
                      navigate('/compare');
                    });
                  }
                }}
              >
                <Trash2Icon /> Delete
              </Button>
            )}
          </>
        }
      />
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {c.capacity && c.capacity.verdict !== 'ok' && (
        <Alert variant="warning">
          <AlertDescription>You chose to run this on a strained machine. {c.capacity.reasons[0]}</AlertDescription>
        </Alert>
      )}
      {c.baseline && !c.baseline.passed && (
        <Alert variant="warning">
          <AlertDescription>The check command fails on the unchanged code too, so a failing check says nothing about a candidate.</AlertDescription>
        </Alert>
      )}
      {c.judgeError && (
        <Alert variant="warning">
          <AlertDescription>The judge could not score the results: {c.judgeError}</AlertDescription>
        </Alert>
      )}
      {c.status === 'judging' && (
        <Alert variant="info">
          <AlertDescription className="flex items-center gap-2">
            <Spinner className="size-3.5" /> The judge is scoring the results without knowing which model made which.
          </AlertDescription>
        </Alert>
      )}

      {working && <Progress comparisonId={id} candidates={c.candidates} navigate={navigate} />}

      {!working && c.status !== 'stopped' && <ConfidencePanel c={c} />}
      {finishedCount >= 1 && (
        <>
          {!working && <GroupTable c={c} />}
          {!working && <Progress comparisonId={id} candidates={c.candidates.filter((x) => x.status !== 'done')} navigate={navigate} />}
          <Scoreboard
            board={board}
            weights={weights}
            onWeights={setWeights}
            winnerId={c.winnerId}
            canPick={!working}
            onPick={(cid) => void act(() => post(`/api/compare/${id}/winner`, { candidateId: cid }))}
          />
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Every metric</h2>
            <MetricsTable candidates={c.candidates.filter((x) => board.rows.some((r) => r.candidate.id === x.id))} kind={c.task.kind} criteria={criteria} />
            <p className="text-xs text-muted-foreground">
              Green marks the best value in a row. Cost comes from what each engine reports, or from the prices you entered (marked est.). Time is wall clock
              and includes waiting for the model.{' '}
              {c.candidates.some((x) => x.metrics.cost.source === 'unknown')
                ? 'Some engines report no cost: add a price per million tokens when you start a comparison to estimate it.'
                : ''}
            </p>
          </section>
          <section className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold">Results side by side</h2>
            <SideBySide comparison={c} candidates={c.candidates} version={version} />
          </section>
        </>
      )}
      {finishedCount === 0 && !working && (
        <EmptyState title="No candidate finished" description="Open a candidate's run to see what went wrong, then start the comparison again." />
      )}
      {c.candidates.some((x) => ['failed', 'skipped', 'incomplete'].includes(x.status)) && !working && finishedCount > 0 && (
        <p className="text-xs text-muted-foreground">
          {c.candidates.filter((x) => ['failed', 'skipped', 'incomplete'].includes(x.status)).length} candidate(s) did not finish and are left out of the
          ranking:{' '}
          {c.candidates
            .filter((x) => ['failed', 'skipped', 'incomplete'].includes(x.status))
            .map((x) => `${x.label} (${x.error ?? x.status}, ${costText(x.metrics.cost)}, ${duration(x.metrics.durationMs)})`)
            .join('; ')}
        </p>
      )}
    </div>
  );
}

export function ComparePage({ comparisonId, navigate, prefill }: { comparisonId?: string; navigate: (p: string) => void; prefill?: Prefill }) {
  const [creating, setCreating] = useState(!!prefill);
  const [limiting, setLimiting] = useState(false);
  return (
    <div className="page">
      {!comparisonId && (
        <PageHeader
          title="Compare models"
          description="Give one task to several engines and models, in parallel or one after another within what your machine can take, and see their cost, speed and results side by side."
          actions={
            <>
              <Button variant="outline" onClick={() => setLimiting(true)} title="How much of this machine comparisons may use">
                <GaugeIcon /> Machine limits
              </Button>
              <Button onClick={() => setCreating(true)}>
                <PlusIcon /> New comparison
              </Button>
            </>
          }
        />
      )}
      {comparisonId ? <Detail id={comparisonId} navigate={navigate} /> : <List navigate={navigate} onNew={() => setCreating(true)} />}
      <LimitsDialog open={limiting} onClose={() => setLimiting(false)} />
      <NewComparison open={creating} onClose={() => setCreating(false)} prefill={prefill} onStarted={(id) => navigate(`/compare/${id}`)} />
    </div>
  );
}
