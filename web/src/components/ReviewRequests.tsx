import { EyeIcon, GitPullRequestIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { timeAgo, useEvents, useLoad } from '../api';

export interface ReviewWatchView {
  config: { enabled: boolean; teams: string[]; authors: string[]; includeDrafts: boolean; notify: boolean; panel: boolean };
  lastCheckAt?: number;
  lastError?: string;
  me?: string;
  prs: { teams: string[]; repo: string; number: number; title: string; url: string; author: string; createdAt: string; draft: boolean }[];
}

/** Kept mounted in the shell, so the Sessions panel opens with the list ready. */
export function useReviewRequests(): ReviewWatchView | undefined {
  const view = useLoad<ReviewWatchView>('/api/reviews');
  useEvents('reviews', () => view.reload());
  return view.data;
}

/** Pull requests waiting for a review of the watched teams, at the bottom of the Sessions panel. */
export function ReviewRequests({ view: d }: { view?: ReviewWatchView }) {
  if (!d?.config.enabled || !d.config.panel || d.prs.length === 0) {
    return null;
  }
  return (
    <section aria-label="Waiting for review" className="flex max-h-[40%] shrink-0 flex-col border-t">
      <div className="flex items-center gap-1.5 px-3.5 pt-2 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        <EyeIcon className="size-3.5" />
        <span className="flex-1">Waiting for review</span>
        <Badge variant="warning" className="h-4 px-1 text-[10px]">
          {d.prs.length}
        </Badge>
      </div>
      <div className="min-h-0 overflow-auto px-1.5 pb-2">
        {d.prs.map((p) => (
          <div key={p.url} className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent" title={`${p.repo} #${p.number}: ${p.title}`}>
            <GitPullRequestIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm">{p.title}</div>
              <div className="truncate text-[11px] text-muted-foreground">
                {p.author} · {p.repo.split('/')[1]} #{p.number} · {timeAgo(Date.parse(p.createdAt))}
              </div>
            </div>
            <Button size="xs" asChild>
              <a href={p.url} target="_blank" rel="noreferrer">
                Review
              </a>
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
