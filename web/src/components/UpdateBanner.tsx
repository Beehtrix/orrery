import { CircleCheckIcon, DownloadIcon, ExternalLinkIcon, RefreshCwIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { del, get, post, timeAgo, useEvents, useLoad } from '../api';

interface UpdateCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  url: string;
}

interface UpdateJob {
  from: string;
  to?: string;
  phase: 'pulling' | 'building' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  error?: string;
  log?: string;
}

export interface UpdateView {
  branch: string;
  repo?: string;
  clone?: string;
  current: { sha?: string; short: string; source: 'image' | 'clone' };
  checkedAt?: number;
  error?: string;
  available: boolean;
  behind: number;
  latest?: string;
  commits: UpdateCommit[];
  compareUrl?: string;
  blocker?: string;
  job?: UpdateJob;
}

const DISMISSED_KEY = 'orrery:update-dismissed';
const RESTART_POLL_MS = 4000;
const short = (sha?: string): string => sha?.slice(0, 7) ?? '';

function Log({ text }: { text?: string }) {
  if (!text) {
    return null;
  }
  return (
    <details className="w-full">
      <summary className="cursor-pointer text-xs">Output</summary>
      <pre className="mt-1 max-h-48 w-full overflow-auto rounded bg-muted p-2 text-[11px] leading-snug whitespace-pre-wrap text-foreground">{text}</pre>
    </details>
  );
}

/** Global banner: new commits on the app's main branch, and the one-click pull + rebuild of this container. */
export function UpdateBanner({ activeRuns }: { activeRuns: number }) {
  const view = useLoad<UpdateView>('/api/update');
  useEvents('update', () => view.reload());
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY) ?? '');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [restarting, setRestarting] = useState(false);
  const data = view.data;
  const running = data?.job?.phase === 'pulling' || data?.job?.phase === 'building';

  // The container is replaced during the rebuild: the live events connection drops, so poll until the new process answers.
  useEffect(() => {
    if (!running) {
      return;
    }
    const timer = setInterval(() => {
      get<UpdateView>('/api/update')
        .then((d) => {
          setRestarting(false);
          view.setData(d);
        })
        .catch(() => setRestarting(true));
    }, RESTART_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  if (!data) {
    return null;
  }

  const apply = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      view.setData(await post<UpdateView>('/api/update/apply'));
      setOpen(false);
    } catch (e) {
      setError((e as Error).message);
      view.reload();
    } finally {
      setBusy(false);
    }
  };
  const dismissJob = async (): Promise<void> => view.setData(await del<UpdateView>('/api/update/job'));
  const dismiss = (): void => {
    localStorage.setItem(DISMISSED_KEY, data.latest ?? '');
    setDismissed(data.latest ?? '');
  };

  const job = data.job;
  let banner = null;
  if (job && running) {
    banner = (
      <Alert variant="info">
        <Spinner />
        <AlertTitle>
          Updating Orrery to {short(job.to) || data.branch}:{' '}
          {restarting ? 'restarting the container' : job.phase === 'pulling' ? `pulling ${data.branch}` : 'building the image'}...
        </AlertTitle>
        <AlertDescription>
          <p>The app restarts when the new image is ready; this page reconnects on its own. Runs in progress stop at the restart.</p>
          <Log text={job.log} />
        </AlertDescription>
      </Alert>
    );
  } else if (job?.phase === 'failed') {
    banner = (
      <Alert variant="destructive">
        <TriangleAlertIcon />
        <AlertTitle className="flex items-center gap-2">
          <span className="flex-1">Update failed: {job.error}</span>
          {data.available && !data.blocker && (
            <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
              <RefreshCwIcon /> Retry
            </Button>
          )}
          <Button size="xs" variant="ghost" aria-label="Dismiss" onClick={() => void dismissJob()}>
            <XIcon />
          </Button>
        </AlertTitle>
        <AlertDescription>
          <p>The running app was left as it was.</p>
          <Log text={job.log} />
        </AlertDescription>
      </Alert>
    );
  } else if (job?.phase === 'done') {
    banner = (
      <Alert variant="info">
        <CircleCheckIcon />
        <AlertTitle className="flex items-center gap-2">
          <span className="flex-1">
            Orrery updated to {short(job.to)} ({timeAgo(job.finishedAt)}).
          </span>
          <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
            <RefreshCwIcon /> Reload page
          </Button>
          <Button size="xs" variant="ghost" aria-label="Dismiss" onClick={() => void dismissJob()}>
            <XIcon />
          </Button>
        </AlertTitle>
      </Alert>
    );
  } else if (data.available && dismissed !== data.latest) {
    banner = (
      <Alert variant="warning">
        <DownloadIcon />
        <AlertTitle className="flex items-center gap-2">
          <span className="flex-1">
            Update available: {data.behind} new commit{data.behind === 1 ? '' : 's'} on {data.branch} ({data.current.short} → {short(data.latest)}).
          </span>
          <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
            What&apos;s new
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              {/* A span keeps the tooltip working while the button is disabled. */}
              <span>
                <Button size="xs" disabled={!!data.blocker || busy} onClick={() => setOpen(true)}>
                  <DownloadIcon /> Update &amp; rebuild
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              {data.blocker ?? `Pull ${data.branch} into ${data.clone ?? 'the clone'} and rebuild the container.`}
            </TooltipContent>
          </Tooltip>
          <Button size="xs" variant="ghost" aria-label="Dismiss until the next commit" title="Dismiss until the next commit" onClick={dismiss}>
            <XIcon />
          </Button>
        </AlertTitle>
        {data.blocker && <AlertDescription>{data.blocker}</AlertDescription>}
      </Alert>
    );
  }

  return (
    <>
      {banner && <div className="relative z-10 border-b bg-background/80 px-4 py-2 backdrop-blur">{banner}</div>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Update Orrery to {short(data.latest)} ({data.behind} commit{data.behind === 1 ? '' : 's'})
            </DialogTitle>
            <DialogDescription>
              Pulls {data.branch} of {data.repo} into {data.clone}, rebuilds the image with docker compose and restarts the container. Running{' '}
              {data.current.short}
              {data.current.source === 'clone' ? ' (from the clone; this image was built without GIT_SHA)' : ''}.
            </DialogDescription>
          </DialogHeader>
          <ul className="flex max-h-80 flex-col divide-y overflow-auto rounded-md border text-sm">
            {data.commits.map((c) => (
              <li key={c.sha} className="flex items-baseline gap-2 px-3 py-1.5">
                <a href={c.url} target="_blank" rel="noopener noreferrer" className="font-mono text-xs">
                  {short(c.sha)}
                </a>
                <span className="flex-1 truncate" title={c.message}>
                  {c.message}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {c.author} · {timeAgo(Date.parse(c.date))}
                </span>
              </li>
            ))}
          </ul>
          {data.behind > data.commits.length && <p className="text-xs text-muted-foreground">Showing the latest {data.commits.length}.</p>}
          {data.compareUrl && (
            <a href={data.compareUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm">
              Full comparison on GitHub <ExternalLinkIcon className="size-3.5" />
            </a>
          )}
          {activeRuns > 0 && (
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertTitle>
                {activeRuns} run{activeRuns === 1 ? ' is' : 's are'} in progress and will stop when the container restarts.
              </AlertTitle>
            </Alert>
          )}
          {(data.blocker || error) && (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>{error ?? data.blocker}</AlertTitle>
            </Alert>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Later
            </Button>
            <Button disabled={!!data.blocker || busy} onClick={() => void apply()}>
              {busy ? <Spinner /> : <DownloadIcon />} Update &amp; rebuild
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
