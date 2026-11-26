import { CheckIcon, CircleCheckIcon, EyeIcon, EyeOffIcon, GitPullRequestIcon, XIcon } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { post, timeAgo, useEvents, useLoad } from '../api';

export type ReviewPr = { teams: string[]; repo: string; number: number; title: string; url: string; author: string; createdAt: string; draft: boolean; approvedBy: string[] };

export interface ReviewWatchView {
  config: { enabled: boolean; teams: string[]; authors: string[]; repos: string[]; includeDrafts: boolean; notify: boolean; panel: boolean };
  lastCheckAt?: number;
  lastError?: string;
  me?: string;
  prs: ReviewPr[];
  /** Still open, hidden by the user. */
  ignored: ReviewPr[];
}

export const ignorePrs = (urls: string[], ignored = true) => post<ReviewWatchView>('/api/reviews/ignore', { urls, ignored });

export const approvedByMe = (p: ReviewPr, me?: string): boolean => !!me && p.approvedBy.some((l) => l.toLowerCase() === me.toLowerCase());

/** Logins of the approvers, you first as "you". */
export const approvers = (p: ReviewPr, me?: string): string[] => [
  ...(approvedByMe(p, me) ? ['you'] : []),
  ...p.approvedBy.filter((l) => l.toLowerCase() !== me?.toLowerCase()),
];

/** Hash route of the Team pull requests card in Settings. */
export const REVIEWS_SETTINGS = '/settings/reviews';
const HINT_DISMISSED = 'orrery:reviews-hint-dismissed';

/** Kept mounted in the shell, so the Sessions panel opens with the list ready. */
export function useReviewRequests(): ReviewWatchView | undefined {
  const view = useLoad<ReviewWatchView>('/api/reviews');
  useEvents('reviews', () => view.reload());
  return view.data;
}

/** Open pull requests of the watched authors, at the bottom of the Sessions panel; a setup suggestion while the watch is off. */
export function ReviewRequests({ view: d }: { view?: ReviewWatchView }) {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(HINT_DISMISSED) === '1');
  if (d && (!d.config.enabled || !d.config.teams.length)) {
    if (dismissed) {
      return null;
    }
    return (
      <section aria-label="Set up team pull requests" className="flex shrink-0 items-start gap-2 border-t px-3.5 py-2 text-xs text-muted-foreground">
        <GitPullRequestIcon className="mt-0.5 size-3.5 shrink-0" />
        <span className="flex-1">
          List your team&apos;s open pull requests here and get notified of new ones.{' '}
          <a href={`#${REVIEWS_SETTINGS}`} className="font-medium text-primary hover:underline">
            Set it up
          </a>
        </span>
        <Button
          variant="ghost"
          size="xs"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={() => {
            localStorage.setItem(HINT_DISMISSED, '1');
            setDismissed(true);
          }}
        >
          <XIcon />
        </Button>
      </section>
    );
  }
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
        {d.prs.map((p) => {
          const mine = approvedByMe(p, d.me);
          const approved = approvers(p, d.me);
          return (
            <div
              key={p.url}
              className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent"
              title={`${p.repo} #${p.number}: ${p.title}${approved.length ? `\nApproved by ${approved.join(', ')}` : ''}`}
            >
              {mine ? <CircleCheckIcon className="size-3.5 shrink-0 text-emerald-500" /> : <GitPullRequestIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{p.title}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {approved.length > 0 && (
                    <span className="font-medium text-emerald-600 dark:text-emerald-400">
                      <CheckIcon className="inline size-3 align-[-2px]" /> {approved.join(', ')} ·{' '}
                    </span>
                  )}
                  {p.author} · {p.repo.split('/')[1]} #{p.number} · {timeAgo(Date.parse(p.createdAt))}
                </div>
              </div>
              <Button size="xs" variant={mine ? 'outline' : 'default'} asChild>
                <a href={p.url} target="_blank" rel="noreferrer">
                  {mine ? 'Open' : 'Review'}
                </a>
              </Button>
              <Button variant="ghost" size="xs" title="Ignore this pull request" aria-label={`Ignore ${p.repo} #${p.number}`} onClick={() => void ignorePrs([p.url])}>
                <EyeOffIcon />
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
