import { useEffect, useMemo, useRef } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { get, useEvents, useLoad } from '../api';
import type { ReleaseStatus } from '../types';

const versionParts = (tag: string): number[] => (/(\d+(?:\.\d+)*)/.exec(tag)?.[1] ?? '').split('.').map(Number);

function newerFirst(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d) {
      return d;
    }
  }
  return 0;
}

const repoName = (repo: string): string => repo.split('/').pop() ?? repo;

/** The master release that contains the item's work; blinks when it is released but a Deploy subtask is still open. */
export function ReleaseBadge({ status }: { status?: ReleaseStatus }) {
  if (!status || status.merged === 0) {
    return null;
  }
  const top = [...status.releases].sort((a, b) => newerFirst(a.tag, b.tag))[0];
  const details = status.releases.length
    ? status.releases.map((r) => `${repoName(r.repo)} ${r.tag}: staging ${r.stg ? 'yes' : 'not yet'}, production ${r.prd ? 'yes' : 'not yet'}`).join('\n')
    : 'Merged, but CI has not tagged a master release yet.';
  return (
    <Badge
      variant={!top ? 'outline' : status.prd ? 'success' : status.stg ? 'info' : 'secondary'}
      title={status.blink ? `${status.blink}\n\n${details}` : details}
      className={cn('h-4 shrink-0 px-1 text-[10px] tabular-nums', status.blink && 'animate-tab-blink border-amber-500')}
    >
      {top ? `${top.tag}${status.releases.length > 1 ? ` +${status.releases.length - 1}` : ''}` : 'no tag yet'}
    </Badge>
  );
}

/** Release status of work items; the server computes it in the background and announces each result. */
export function useReleases(ids: number[], refresh = 0): Record<number, ReleaseStatus> {
  const key = useMemo(() => [...new Set(ids)].sort((a, b) => a - b).join(','), [ids]);
  const loaded = useLoad<Record<number, ReleaseStatus>>(key ? `/api/releases?ids=${key}` : undefined);
  // One forced recompute per page refresh; the results come back through the `releases` events.
  useEffect(() => {
    if (refresh && key) {
      void get(`/api/releases?ids=${key}&refresh=1`).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh]);
  const reload = useRef(loaded.reload);
  reload.current = loaded.reload;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEvents('releases', () => {
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      reload.current();
    }, 1500);
  });
  useEffect(() => {
    const every = setInterval(() => reload.current(), 10 * 60_000);
    return () => {
      clearInterval(every);
      clearTimeout(timer.current);
    };
  }, []);
  return loaded.data ?? {};
}
