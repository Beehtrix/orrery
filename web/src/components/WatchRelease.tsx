import { CheckIcon, CircleAlertIcon, ClipboardPasteIcon, ExternalLinkIcon, EyeIcon, GitPullRequestIcon, Link2Icon, WorkflowIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { get, post, useLoad } from '../api';
import { isDemoMode } from '../demo/mode';
import { DEMO_RELEASE_LINKS } from '../demo/world';
import type { DeployEnv, Deployment } from '../pages/deployments/shared';
import { type WorkItemHit, WorkItemPicker } from './WorkItemPicker';

export type WatchStep = 'pipeline-running' | 'pipeline-failed' | 'awaiting-approval' | 'ready-to-merge' | 'merged' | 'abandoned';

export interface WatchPreview {
  source: 'run' | 'pr';
  url: string;
  env: DeployEnv;
  component: string;
  services: string[];
  releaseTag: string;
  currentTag?: string;
  step: WatchStep;
  detail?: string;
  startedAt: number;
  runId?: number;
  runUrl?: string;
  pr?: { id: number; title: string; url: string };
  trackedBy?: string;
}

/** Links of a release pipeline run or a release pull request in Azure DevOps. */
export const RELEASE_LINK = /^https:\/\/(dev\.azure\.com|[\w-]+\.visualstudio\.com)\/\S*(_build\/results\?\S*buildId=\d+|_git\/\S+\/pullrequest\/\d+)/i;

const ENV_LABEL: Record<DeployEnv, string> = { stg: 'Staging', prd: 'Production' };
const INSPECT_DELAY_MS = 350;

const STAGES = ['Pipeline', 'Approvals', 'Merge', 'Rollout'] as const;
/** Index of the stage a release is at in STAGES. */
const STAGE_OF: Record<WatchStep, number> = {
  'pipeline-running': 0,
  'pipeline-failed': 0,
  'awaiting-approval': 1,
  'ready-to-merge': 2,
  merged: 3,
  abandoned: 1,
};
const STOPPED: WatchStep[] = ['pipeline-failed', 'abandoned'];

function StageLine({ step }: { step: WatchStep }) {
  const at = STAGE_OF[step];
  const stopped = STOPPED.includes(step);
  return (
    <ol className="flex items-center gap-1.5" aria-label="Where the release is">
      {STAGES.map((s, i) => (
        <li key={s} className="flex flex-1 items-center gap-1.5">
          <span
            className={cn(
              'flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold',
              i < at && 'border-emerald-500 bg-emerald-500 text-white',
              i === at && !stopped && 'border-primary bg-primary/15 text-primary ring-2 ring-primary/20',
              i === at && stopped && 'border-destructive bg-destructive text-white',
              i > at && 'text-muted-foreground',
            )}
          >
            {i < at ? <CheckIcon className="size-3" /> : i + 1}
          </span>
          <span className={cn('text-xs', i === at ? 'font-medium text-foreground' : 'text-muted-foreground')}>{s}</span>
          {i < STAGES.length - 1 && <span className={cn('h-px flex-1', i < at ? 'bg-emerald-500' : 'bg-border')} />}
        </li>
      ))}
    </ol>
  );
}

function PreviewCard({ p }: { p: WatchPreview }) {
  const stopped = STOPPED.includes(p.step);
  return (
    <div className={cn('flex flex-col gap-3 rounded-lg border p-4', stopped ? 'border-destructive/40' : 'border-primary/30 bg-primary/5')}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={p.env === 'prd' ? 'destructive' : 'info'}>{ENV_LABEL[p.env]}</Badge>
        <span className="font-semibold">{p.component}</span>
        <span className="font-mono text-sm">{p.releaseTag}</span>
        {p.currentTag && <span className="text-xs text-muted-foreground">replaces {p.currentTag}</span>}
      </div>
      <StageLine step={p.step} />
      {p.detail && <p className={cn('text-xs', stopped ? 'text-destructive' : 'text-muted-foreground')}>{p.detail}</p>}
      <div className="flex flex-col gap-1 border-t pt-2 text-xs">
        {p.runUrl && (
          <a href={p.runUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5">
            <WorkflowIcon className="size-3.5" /> Pipeline run {p.runId} <ExternalLinkIcon className="size-3" />
          </a>
        )}
        {p.pr && (
          <a href={p.pr.url} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1.5">
            <GitPullRequestIcon className="size-3.5 shrink-0" />{' '}
            <span className="truncate">
              PR {p.pr.id}: {p.pr.title}
            </span>{' '}
            <ExternalLinkIcon className="size-3 shrink-0" />
          </a>
        )}
        {p.services.length > 0 && <span className="text-muted-foreground">Services: {p.services.join(', ')}</span>}
      </div>
    </div>
  );
}

/** Watch mode of the New deployment dialog: paste a link, see the release, track it. */
export function WatchReleaseForm({
  initialUrl = '',
  area,
  onClose,
  navigate,
}: {
  initialUrl?: string;
  area?: string;
  onClose: () => void;
  navigate: (p: string) => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [preview, setPreview] = useState<WatchPreview>();
  const [error, setError] = useState<string>();
  const [inspecting, setInspecting] = useState(false);
  const [workItem, setWorkItem] = useState<WorkItemHit>();
  const [watching, setWatching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const link = url.trim();
  const looksLikeLink = /^https?:\/\//i.test(link);
  const suggestions = useLoad<{ items: WorkItemHit[] }>(
    preview ? `/api/workitems/deploy-suggestions?env=${preview.env}${area ? `&area=${encodeURIComponent(area)}` : ''}` : undefined,
    [preview?.env, area],
  );

  useEffect(() => {
    setPreview(undefined);
    setError(undefined);
    if (!looksLikeLink) {
      return;
    }
    let stale = false;
    const t = setTimeout(
      () => {
        setInspecting(true);
        get<WatchPreview>(`/api/deploy/inspect?url=${encodeURIComponent(link)}`)
          .then((p) => !stale && setPreview(p))
          .catch((e: Error) => !stale && setError(e.message))
          .finally(() => !stale && setInspecting(false));
      },
      // A pasted or prefilled link is read at once; typing waits for a pause.
      link === initialUrl.trim() || RELEASE_LINK.test(link) ? 0 : INSPECT_DELAY_MS,
    );
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [link, looksLikeLink, initialUrl]);

  const pasteFromClipboard = async (): Promise<void> => {
    try {
      setUrl((await navigator.clipboard.readText()).trim());
    } catch {
      input.current?.focus();
    }
  };

  const watch = async (): Promise<void> => {
    if (!preview) {
      return;
    }
    setWatching(true);
    setError(undefined);
    try {
      const r = await post<{ existing: boolean; deployment: Deployment }>('/api/deploy/watch', {
        url: link,
        workItemId: workItem?.id,
        workItemTitle: workItem?.title,
        area,
      });
      onClose();
      navigate(`/deployments/${r.deployment.id}`);
    } catch (e) {
      setError((e as Error).message);
      setWatching(false);
    }
  };

  const stopped = !!preview && STOPPED.includes(preview.step);
  return (
    <>
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Release link</h3>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Link2Icon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={input}
              autoFocus
              value={url}
              className="pl-8"
              placeholder="Release pipeline run or release pull request link"
              aria-label="Release link"
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && preview && !preview.trackedBy && !stopped && void watch()}
            />
            {inspecting && <Spinner className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />}
          </div>
          <Button variant="outline" onClick={() => void pasteFromClipboard()} title="Paste the link from the clipboard">
            <ClipboardPasteIcon /> Paste
          </Button>
        </div>
        {!link && (
          <p className="text-xs text-muted-foreground">
            For a release someone else started: its <span className="font-medium">pipeline run</span> (…/_build/results?buildId=…) or its{' '}
            <span className="font-medium">release pull request</span>. Tracking continues from where it is: approvals, merge and rollout. Tip: paste a link
            anywhere on this page.
          </p>
        )}
        {!link && isDemoMode() && (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            Try a teammate's release:
            <Button variant="outline" size="xs" onClick={() => setUrl(DEMO_RELEASE_LINKS.run)}>
              <WorkflowIcon /> pipeline run
            </Button>
            <Button variant="outline" size="xs" onClick={() => setUrl(DEMO_RELEASE_LINKS.pr)}>
              <GitPullRequestIcon /> pull request
            </Button>
          </p>
        )}
        {link && !looksLikeLink && <p className="text-xs text-muted-foreground">Paste the full link, starting with https://.</p>}
      </section>
      {error && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {preview && <PreviewCard p={preview} />}
      {preview?.trackedBy && (
        <Alert variant="info">
          <EyeIcon />
          <AlertDescription>This release is already tracked here.</AlertDescription>
        </Alert>
      )}
      {preview && !preview.trackedBy && !stopped && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">
            Task or user story <span className="font-normal text-muted-foreground">(optional, to track the release on it)</span>
          </h3>
          <WorkItemPicker
            area={area}
            value={workItem}
            onChange={setWorkItem}
            suggestions={[{ label: `Waiting for deploy to ${ENV_LABEL[preview.env].toLowerCase()} this sprint`, items: suggestions.data?.items ?? [] }]}
            loadingSuggestions={suggestions.loading}
            emptyHint="Nothing to suggest. Search by id, key or title, or leave it empty."
          />
        </section>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        {preview?.trackedBy ? (
          <Button
            onClick={() => {
              onClose();
              navigate(`/deployments/${preview.trackedBy}`);
            }}
          >
            <EyeIcon /> Open it
          </Button>
        ) : (
          <Button disabled={!preview || stopped || watching} onClick={() => void watch()}>
            {watching ? <Spinner /> : <EyeIcon />} Watch this release
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
