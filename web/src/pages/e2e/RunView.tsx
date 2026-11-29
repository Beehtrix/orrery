import {
  ArrowLeftIcon,
  BanIcon,
  CheckCircle2Icon,
  CheckIcon,
  LogInIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileTextIcon,
  FileArchiveIcon,
  HandIcon,
  MessageSquareIcon,
  PencilIcon,
  RotateCcwIcon,
  TrashIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/layout';
import { PastedImageStrip, usePastedImages } from '@/components/PastedImages';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { cn, itemRef } from '@/lib/utils';
import { backTarget } from '@/nav';
import { del, download, post, timeAgo, useEvents, useLoad } from '../../api';
import { JsonView, type PathActions } from './JsonView';
import { LiveBrowser } from './LiveBrowser';
import { type Artifact, artifactUrl, duration, type E2eRun, iconOf, RUN_STATUS, STEP_STATUS, type StepResult, TYPE_STYLE } from './model';

export function StatusIcon({ status, className }: { status: StepResult['status']; className?: string }) {
  const c = cn('size-4 shrink-0', className);
  switch (status) {
    case 'passed':
      return <CheckCircle2Icon className={cn(c, 'text-emerald-500')} />;
    case 'failed':
      return <XCircleIcon className={cn(c, 'text-destructive')} />;
    case 'running':
      return <Spinner className={cn(c, 'text-sky-500')} />;
    case 'waiting':
      return <HandIcon className={cn(c, 'text-amber-500')} />;
    case 'skipped':
      return <BanIcon className={cn(c, 'text-muted-foreground/60')} />;
    default:
      return <CircleDashedIcon className={cn(c, 'text-muted-foreground/60')} />;
  }
}

function Screenshots({ runId, artifacts }: { runId: string; artifacts: Artifact[] }) {
  const [open, setOpen] = useState<Artifact>();
  const shots = artifacts.filter((a) => a.kind === 'screenshot');
  if (!shots.length) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs font-medium text-muted-foreground">Screenshots</div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
        {shots.map((a) => (
          <button
            key={a.file}
            data-slot="e2e-button"
            type="button"
            className="group cursor-zoom-in overflow-hidden rounded-md border bg-muted/30 text-left"
            onClick={() => setOpen(a)}
          >
            <img
              src={artifactUrl(runId, a.file)}
              alt={a.caption ?? a.file}
              loading="lazy"
              className="aspect-video w-full object-cover object-top transition-transform group-hover:scale-[1.02]"
            />
            <div className="truncate px-2 py-1 text-[11px] text-muted-foreground">{a.caption ?? a.file}</div>
          </button>
        ))}
      </div>
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpen(undefined)}>
        <DialogContent className="max-w-[min(1400px,95vw)]">
          <DialogHeader>
            <DialogTitle>{open?.caption}</DialogTitle>
            <DialogDescription>{open && new Date(open.at).toLocaleString()}</DialogDescription>
          </DialogHeader>
          {open && <img src={artifactUrl(runId, open.file)} alt={open.caption ?? open.file} className="w-full rounded border" />}
          {open && (
            <a className="text-xs" href={artifactUrl(runId, open.file)} target="_blank" rel="noreferrer">
              Open the image in a new tab
            </a>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Section({ title, children, defaultOpen = true }: { title: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="flex flex-col gap-1.5">
      <button
        data-slot="e2e-button"
        type="button"
        className="flex w-fit cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
        {title}
      </button>
      {open && children}
    </div>
  );
}

/** Evidence of one step: error, assertions, extracted values, input, output, logs and screenshots. */
export function StepResultView({ runId, result, outputActions }: { runId: string; result: StepResult; outputActions?: PathActions }) {
  return (
    <div className="flex flex-col gap-3">
      {result.error && (
        <Alert variant="destructive">
          <AlertDescription className="whitespace-pre-wrap break-words">{result.error}</AlertDescription>
        </Alert>
      )}
      {result.manual && result.status !== 'waiting' && (
        <div className="rounded-md border bg-amber-500/5 p-3 text-sm">
          <div className="whitespace-pre-wrap">{result.manual.instructions || 'No instructions'}</div>
          {result.manual.passed !== undefined && (
            <div className="mt-2 text-xs text-muted-foreground">
              Decision: <b className={result.manual.passed ? 'text-emerald-600' : 'text-destructive'}>{result.manual.passed ? 'passed' : 'failed'}</b>
              {result.manual.note ? ` · ${result.manual.note}` : ''}
              {result.manual.at ? ` · ${new Date(result.manual.at).toLocaleString()}` : ''}
            </div>
          )}
        </div>
      )}
      {result.assertions.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-xs font-medium text-muted-foreground">
            Assertions ({result.assertions.filter((a) => a.passed).length}/{result.assertions.length})
          </div>
          <div className="divide-y rounded-md border">
            {result.assertions.map((a) => (
              <div key={a.id} className="flex items-start gap-2 px-2.5 py-1.5 text-sm">
                {a.passed ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-emerald-500" /> : <XIcon className="mt-0.5 size-4 shrink-0 text-destructive" />}
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words">{a.label}</span>
                  {!a.passed && a.message && <span className="break-words text-xs text-destructive">{a.message}</span>}
                </div>
                <code className="max-w-[45%] shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-[11px]" title={JSON.stringify(a.actual)}>
                  {JSON.stringify(a.actual) ?? 'undefined'}
                </code>
              </div>
            ))}
          </div>
        </div>
      )}
      {Object.keys(result.extracted).length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(result.extracted).map(([k, v]) => (
            <Badge key={k} variant="outline" className="max-w-full font-mono" title={JSON.stringify(v)}>
              <span className="text-pink-500">{k}</span> = <span className="truncate">{JSON.stringify(v)}</span>
            </Badge>
          ))}
        </div>
      )}
      <Screenshots runId={runId} artifacts={result.artifacts} />
      {result.input !== undefined && (
        <Section title="Input" defaultOpen={false}>
          <JsonView value={result.input} />
        </Section>
      )}
      {result.output !== undefined && (
        <Section title={outputActions ? 'Output (hover a value to assert on it or save it)' : 'Output'}>
          <JsonView value={result.output} actions={outputActions} />
        </Section>
      )}
      {result.logs.length > 0 && (
        <Section title={`Logs (${result.logs.length})`} defaultOpen={result.status === 'failed'}>
          <pre className="max-h-60 overflow-auto rounded-md border bg-muted/30 p-2 text-xs whitespace-pre-wrap">{result.logs.join('\n')}</pre>
        </Section>
      )}
    </div>
  );
}

export function SignInPanel({ run, result, onDone }: { run: E2eRun; result: StepResult; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const decide = async (passed: boolean): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await post(`/api/e2e/runs/${run.id}/steps/${result.stepId}/decision`, { passed });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-amber-500/50 bg-amber-500/5 p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <LogInIcon className="size-4 text-amber-500" /> Sign in to continue
      </div>
      <div className="text-sm text-muted-foreground">
        This is the run's own browser. Sign in below (SSO, MFA and authenticator prompts included); the run continues by itself once you are signed in, and the
        sign-in is kept for the next runs on {run.env.name}.
      </div>
      <LiveBrowser runId={run.id} interactive />
      {error && <div className="text-xs text-destructive">{error}</div>}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void decide(true)}
          title="Continue now, when the page does not show it is signed in the way the step expects"
        >
          <CheckIcon /> I am signed in
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide(false)}>
          <XIcon /> Give up
        </Button>
      </div>
    </div>
  );
}

function ManualDecision({ run, result, onDone }: { run: E2eRun; result: StepResult; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const images = usePastedImages();
  const decide = async (passed: boolean): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await post(`/api/e2e/runs/${run.id}/steps/${result.stepId}/decision`, { passed, note: note.trim() || undefined, images: images.payload() });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-amber-500/50 bg-amber-500/5 p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <HandIcon className="size-4 text-amber-500" /> Your check
      </div>
      <div className="whitespace-pre-wrap text-sm">{result.manual?.instructions || 'Confirm the step.'}</div>
      <Textarea
        rows={2}
        placeholder="Note for the report (optional). Paste screenshots here as evidence."
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onPaste={images.onPaste}
      />
      <PastedImageStrip images={images.images} onRemove={images.remove} />
      {(error || images.error) && <div className="text-xs text-destructive">{error ?? images.error}</div>}
      <LiveBrowser runId={run.id} interactive />
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => void decide(true)}>
          <CheckIcon /> Passed
        </Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void decide(false)}>
          <XIcon /> Failed
        </Button>
      </div>
    </div>
  );
}

export function ExportMenu({ runId, size = 'sm' }: { runId: string; size?: 'sm' | 'xs' }) {
  const go = (format: string, name: string): void => void download(`/api/e2e/runs/${runId}/export?format=${format}`, name);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size={size}>
          <DownloadIcon /> Export <ChevronDownIcon className="size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>Evidence</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => go('zip', 'e2e-report.zip')}>
          <FileArchiveIcon /> Evidence bundle (.zip)
          <span className="ml-auto text-[11px] text-muted-foreground">all formats + images</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('html', 'e2e-report.html')}>
          <FileTextIcon /> HTML report
          <span className="ml-auto text-[11px] text-muted-foreground">screenshots inside</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => window.open(`/api/e2e/runs/${runId}/export?format=html&inline=1`, '_blank', 'noopener')}>
          <ExternalLinkIcon /> Open the report (print to PDF)
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go('md', 'e2e-report.md')}>
          <FileTextIcon /> Markdown
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('junit', 'e2e-report.junit.xml')}>
          <FileCodeIcon /> JUnit XML
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => go('json', 'e2e-report.json')}>
          <FileCodeIcon /> JSON (raw evidence)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RunView({ runId, navigate }: { runId: string; navigate: (p: string) => void }) {
  const run = useLoad<E2eRun>(`/api/e2e/runs/${runId}`);
  useEvents('e2e.run', (e) => {
    if ((e.data as { id: string }).id === runId) {
      run.reload();
    }
  });
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const r = run.data;
  const back = backTarget({ path: r ? `/e2e/tests/${r.testId}` : '/e2e/runs', label: 'Back to the test' });

  // Follow the step that is running, until the user picks one.
  const current = r?.steps.find((s) => s.status === 'running' || s.status === 'waiting') ?? r?.steps.find((s) => s.status === 'failed');
  const shown = r?.steps.find((s) => s.stepId === selected) ?? current ?? r?.steps.find((s) => s.status !== 'skipped') ?? r?.steps[0];
  useEffect(() => setSelected(undefined), [runId]);

  if (run.error) {
    return (
      <div className="page">
        <Alert variant="destructive">
          <AlertDescription>{run.error}</AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!r) {
    return (
      <div className="page items-center">
        <Spinner />
      </div>
    );
  }
  const status = RUN_STATUS[r.status];
  const counts = {
    passed: r.steps.filter((s) => s.status === 'passed').length,
    failed: r.steps.filter((s) => s.status === 'failed').length,
    total: r.steps.length,
  };
  const active = r.status === 'running' || r.status === 'waiting';
  const act = async (fn: () => Promise<unknown>, done?: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      await fn();
      if (done) {
        setInfo(done);
      }
      run.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const rerun = (): Promise<void> =>
    act(async () => {
      const next = await post<E2eRun>(`/api/e2e/tests/${r.testId}/run`, { envId: r.env.id, inputs: r.inputs });
      navigate(`/e2e/runs/${next.id}`);
    });

  return (
    <div className="page">
      <Button variant="ghost" size="xs" className="w-fit" onClick={() => back.go(navigate)}>
        <ArrowLeftIcon /> {back.label}
      </Button>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {r.testName}
            <Badge variant={status.variant} className="text-sm">
              {active && <Spinner className="size-3" />} {status.label}
            </Badge>
          </span>
        }
        description={
          <>
            {r.env.name} · started {timeAgo(r.startedAt)}
            {r.endedAt ? ` · took ${duration(r.endedAt - r.startedAt)}` : ''} · {counts.passed}/{counts.total} steps passed
            {r.trigger === 'partial' ? ' · partial run' : ''}
            {r.workItem && (
              <>
                {' · '}
                <a href={r.workItem.url ?? '#'} target="_blank" rel="noreferrer">
                  {itemRef(r.workItem)}
                </a>
              </>
            )}
          </>
        }
        actions={
          <>
            {active ? (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(() => post(`/api/e2e/runs/${r.id}/cancel`))}>
                <XIcon /> Cancel
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void rerun()}>
                <RotateCcwIcon /> Run again
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => navigate(`/e2e/tests/${r.testId}`)}>
              <PencilIcon /> Edit test
            </Button>
            {r.workItem && !active && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                title={r.postedToWorkItemAt ? `Posted ${timeAgo(r.postedToWorkItemAt)}; posts again` : `Adds the result as a comment on ${itemRef(r.workItem)}`}
                onClick={() => void act(() => post(`/api/e2e/runs/${r.id}/comment`), `Result posted on ${itemRef(r.workItem!)}`)}
              >
                <MessageSquareIcon /> {r.postedToWorkItemAt ? 'Posted to the work item' : 'Post to the work item'}
                {r.workItem.id}
              </Button>
            )}
            <ExportMenu runId={r.id} />
            {!active && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Delete the run"
                title="Delete the run and its screenshots"
                disabled={busy}
                onClick={() => {
                  if (confirm('Delete this run and its evidence?')) {
                    void act(async () => {
                      await del(`/api/e2e/runs/${r.id}`);
                      navigate(`/e2e/tests/${r.testId}`);
                    });
                  }
                }}
              >
                <TrashIcon />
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
      {info && (
        <Alert variant="info">
          <AlertDescription>{info}</AlertDescription>
        </Alert>
      )}
      {r.error && (
        <Alert variant="destructive">
          <AlertDescription>{r.error}</AlertDescription>
        </Alert>
      )}
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-label={`${counts.passed} of ${counts.total} steps passed`}>
        <div className="flex h-full">
          {r.steps.map((s) => (
            <div
              key={s.stepId}
              className={cn('h-full flex-1 border-r border-background last:border-0', STEP_STATUS[s.status].dot.replace('animate-pulse', ''))}
              title={`${s.title}: ${s.status}`}
            />
          ))}
        </div>
      </div>
      <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(260px,340px)_1fr]">
        <ol className="flex flex-col gap-1" aria-label="Steps">
          {r.steps.map((s, i) => {
            const Icon = iconOf(r.test.steps.find((d) => d.id === s.stepId) ?? { type: s.type, config: {} });

            return (
              <li key={s.stepId}>
                <button
                  data-slot="e2e-button"
                  type="button"
                  onClick={() => setSelected(s.stepId)}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted/50',
                    shown?.stepId === s.stepId ? 'border-primary/60 bg-primary/5' : 'border-transparent',
                    s.status === 'skipped' && 'opacity-60',
                  )}
                >
                  <span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                  <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4', TYPE_STYLE[s.type].color)}>
                    <Icon />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{s.title}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {TYPE_STYLE[s.type].label}
                      {s.durationMs !== undefined ? ` · ${duration(s.durationMs)}` : ''}
                      {s.attempts > 1 ? ` · ${s.attempts} attempts` : ''}
                      {s.artifacts.length ? ` · ${s.artifacts.length} image${s.artifacts.length > 1 ? 's' : ''}` : ''}
                    </span>
                  </span>
                  <StatusIcon status={s.status} />
                </button>
              </li>
            );
          })}
        </ol>
        {shown && (
          <div className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <StatusIcon status={shown.status} />
              <h2 className="text-base font-semibold">{shown.title}</h2>
              <Badge variant={STEP_STATUS[shown.status].variant}>{STEP_STATUS[shown.status].label}</Badge>
              <span className="text-xs text-muted-foreground">
                {TYPE_STYLE[shown.type].label}
                {shown.startedAt ? ` · ${new Date(shown.startedAt).toLocaleTimeString()}` : ''}
                {shown.durationMs !== undefined ? ` · ${duration(shown.durationMs)}` : ''}
              </span>
            </div>
            {shown.status === 'waiting' &&
              r.active &&
              (shown.signIn?.waiting ? (
                <SignInPanel run={r} result={shown} onDone={() => run.reload()} />
              ) : (
                <ManualDecision run={r} result={shown} onDone={() => run.reload()} />
              ))}
            <StepResultView runId={r.id} result={shown} />
          </div>
        )}
      </div>
    </div>
  );
}
