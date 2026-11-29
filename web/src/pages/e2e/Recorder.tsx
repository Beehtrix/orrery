import { CircleDotIcon, ListChecksIcon, MousePointerClickIcon, PlayIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { del, post, put, useEvents } from '../../api';
import { LiveBrowser } from './LiveBrowser';
import { iconOf, type Step, summaryOf, TYPE_STYLE } from './model';

interface RecordingView {
  id: string;
  testId: string;
  envName: string;
  mode: 'act' | 'check';
  steps: Step[];
  notes: string[];
}

/**
 * Record mode: the app opens a browser shown live, the person uses the application as they normally would, and each
 * click, typed value, selection and Enter becomes a step. "Add check" turns the next click into a Check element step.
 */
export function RecorderDialog({
  open,
  onClose,
  testId,
  envId,
  envName,
  defaultUrl,
  insertAfter,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  testId: string;
  envId: string;
  envName: string;
  defaultUrl: string;
  /** Where the steps go: after this step number (1-based), or at the end. */
  insertAfter?: { index: number; title: string };
  onDone: (steps: Step[]) => void;
}) {
  const [url, setUrl] = useState(defaultUrl);
  const [rec, setRec] = useState<RecordingView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ending = useRef(false);

  useEffect(() => {
    if (open) {
      setUrl(defaultUrl);
      setError(undefined);
    }
  }, [open, defaultUrl]);
  useEvents('e2e.recording', (e) => {
    const d = e.data as { id: string; closed?: boolean };
    if (rec && d.id === rec.id && d.closed && !ending.current) {
      setRec(undefined);
      setError('The recording ended (30 minutes without activity, or the app restarted).');
    }
  });
  // Steps come from page events (clicks...): follow them.
  useEffect(() => {
    if (!rec) {
      return;
    }
    let stop = false;
    const t = setInterval(() => {
      if (ending.current) {
        return;
      }
      void fetch(`/api/e2e/recordings/${rec.id}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? (r.json() as Promise<RecordingView>) : undefined))
        .then((v) => !stop && !ending.current && v && setRec(v));
    }, 700);

    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [rec?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn: () => Promise<RecordingView | void>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const v = await fn();
      if (v) {
        setRec(v);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const start = (): Promise<void> => {
    ending.current = false;

    return act(() => post<RecordingView>('/api/e2e/recordings', { testId, envId, url }));
  };
  const finish = (): Promise<void> =>
    act(async () => {
      ending.current = true;
      const v = await post<RecordingView>(`/api/e2e/recordings/${rec!.id}/finish`);
      setRec(undefined);
      onDone(v.steps);
    });
  const discard = async (): Promise<void> => {
    ending.current = true;
    if (rec) {
      await del(`/api/e2e/recordings/${rec.id}`).catch(() => undefined);
      setRec(undefined);
    }
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && (rec ? undefined : onClose())}>
      <DialogContent
        className="max-w-[min(1500px,96vw)]"
        onInteractOutside={(e) => rec && e.preventDefault()}
        onEscapeKeyDown={(e) => rec && e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CircleDotIcon className={cn('size-5', rec ? 'animate-pulse text-red-500' : 'text-muted-foreground')} /> {rec ? 'Recording' : 'Record steps'}
          </DialogTitle>
          <DialogDescription>
            {rec
              ? `On ${rec.envName}. Use the application below as you normally would; each action becomes a step. Use Add check to verify what a page shows.`
              : `Opens a browser on ${envName}. Your clicks, typing and choices become steps${insertAfter ? ` inserted after step ${insertAfter.index}` : ' added at the end of the test'}; you edit them like any other step.`}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {!rec ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            <Field
              label="Start page"
              hint="Environment variables work here, e.g. {{baseUrl}}/partners. A saved sign-in of the environment is used; otherwise sign in in the recorder (it is kept)."
            >
              <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} className="font-mono text-sm" />
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || !url.trim()}>
                {busy ? <Spinner /> : <CircleDotIcon />} Start recording
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="grid min-h-0 gap-4 lg:grid-cols-[1fr_340px]">
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-md border p-0.5" role="group" aria-label="Recorder mode">
                  <Button
                    size="xs"
                    variant={rec.mode === 'act' ? 'secondary' : 'ghost'}
                    onClick={() => void act(() => put<RecordingView>(`/api/e2e/recordings/${rec.id}/mode`, { mode: 'act' }))}
                  >
                    <MousePointerClickIcon /> Use the app
                  </Button>
                  <Button
                    size="xs"
                    variant={rec.mode === 'check' ? 'secondary' : 'ghost'}
                    onClick={() => void act(() => put<RecordingView>(`/api/e2e/recordings/${rec.id}/mode`, { mode: 'check' }))}
                  >
                    <ListChecksIcon /> Add check
                  </Button>
                </div>
                <span className="text-xs text-muted-foreground">
                  {rec.mode === 'check'
                    ? 'Click what the page must show: a Check element step with its text is added. Switch back to keep using the app.'
                    : 'Clicks, typing, selections and Enter are recorded.'}
                </span>
              </div>
              <LiveBrowser
                endpoints={{ frame: `/api/e2e/recordings/${rec.id}/frame`, input: `/api/e2e/recordings/${rec.id}/input` }}
                interactive
                picking={rec.mode === 'check'}
                onSent={(v) => {
                  if (v && typeof v === 'object' && 'steps' in v) {
                    setRec(v as RecordingView);
                  }
                }}
              />
            </div>
            <div className="flex min-h-0 flex-col gap-2">
              <div className="text-sm font-medium">Recorded steps ({rec.steps.length})</div>
              <ol className="flex max-h-[58vh] flex-col gap-1 overflow-y-auto" aria-label="Recorded steps">
                {rec.steps.map((s, i) => {
                  const Icon = iconOf(s);

                  return (
                    <li key={s.id} className="group flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
                      <span className="w-5 shrink-0 text-right text-[11px] text-muted-foreground">{i + 1}</span>
                      <span className={cn('flex size-6 shrink-0 items-center justify-center rounded [&_svg]:size-3.5', TYPE_STYLE[s.type].color)}>
                        <Icon />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{s.title}</span>
                        <span className="truncate font-mono text-[10px] text-muted-foreground" title={summaryOf(s)}>
                          {s.assertions.length ? `${s.assertions[0].path} = ${s.assertions[0].expected}` : summaryOf(s)}
                        </span>
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        aria-label={`Remove ${s.title}`}
                        onClick={() => void act(() => del<RecordingView>(`/api/e2e/recordings/${rec.id}/steps/${s.id}`))}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </li>
                  );
                })}
              </ol>
              {rec.notes.map((n) => (
                <div key={n} className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200">
                  {n}
                </div>
              ))}
              <div className="mt-auto flex flex-col gap-2 border-t pt-2">
                <Button disabled={busy} onClick={() => void finish()}>
                  <PlayIcon /> Stop and add {rec.steps.length} step{rec.steps.length === 1 ? '' : 's'}
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => void discard()}>
                  Discard
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
