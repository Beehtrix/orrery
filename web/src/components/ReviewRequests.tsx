import {
  BotIcon,
  BotMessageSquareIcon,
  CheckIcon,
  CircleCheckIcon,
  EyeIcon,
  EyeOffIcon,
  GitPullRequestIcon,
  HistoryIcon,
  Loader2Icon,
  XIcon,
} from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { post, timeAgo, useEvents, useLoad } from '../api';

type CopilotReview = { status: 'not-started' | 'in-progress' | 'comments' | 'ready'; unresolved: number };

export type ReviewPr = {
  teams: string[];
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  draft: boolean;
  /** Approvals of the head commit. */
  approvedBy: string[];
  /** Approvals of an older commit: new commits since. */
  previouslyApprovedBy: string[];
  /** Absent on lists saved before they were tracked, until the next check. */
  copilot?: CopilotReview;
  checks?: 'success' | 'pending' | 'failure' | null;
};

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

const isMe = (login: string, me?: string): boolean => !!me && login.toLowerCase() === me.toLowerCase();

export const approvedByMe = (p: ReviewPr, me?: string): boolean => p.approvedBy.some((l) => isMe(l, me));

/** The logins, you first as "you". */
export const youFirst = (logins: string[], me?: string): string[] => [
  ...(logins.some((l) => isMe(l, me)) ? ['you'] : []),
  ...logins.filter((l) => !isMe(l, me)),
];

/** Hash route of the Team pull requests card in Settings. */
export const REVIEWS_SETTINGS = '/settings/reviews';
const HINT_DISMISSED = 'orrery:reviews-hint-dismissed';

const CHECKS = {
  success: { label: 'Checks passed', className: 'bg-emerald-500' },
  pending: { label: 'Checks running', className: 'animate-pulse bg-amber-400' },
  failure: { label: 'Checks failed', className: 'bg-red-500' },
};

const COPILOT_CLASS: Record<CopilotReview['status'], string> = {
  'not-started': 'text-muted-foreground/50',
  'in-progress': 'text-sky-500',
  comments: 'text-amber-500',
  ready: 'text-emerald-500',
};

const copilotLabel = (c: CopilotReview): string =>
  ({
    'not-started': 'Copilot review not started',
    'in-progress': 'Copilot is reviewing',
    comments: `Copilot reviewed: ${c.unresolved} unresolved comment${c.unresolved === 1 ? '' : 's'}`,
    ready: 'Copilot reviewed, all its comments resolved',
  })[c.status];

/** Pipeline dot and Copilot review state of a pull request. */
export function PrStatus({ p }: { p: ReviewPr }) {
  const checks = p.checks ? CHECKS[p.checks] : undefined;
  const c = p.copilot;
  return (
    <span className="inline-flex items-center gap-1.5 align-middle">
      {checks && <span role="img" title={checks.label} aria-label={checks.label} className={cn('inline-block size-2 rounded-full', checks.className)} />}
      {c && (
        <span role="img" title={copilotLabel(c)} aria-label={copilotLabel(c)} className={cn('inline-flex items-center gap-0.5', COPILOT_CLASS[c.status])}>
          {c.status === 'in-progress' ? (
            <Loader2Icon className="size-3 animate-spin" />
          ) : c.status === 'comments' ? (
            <BotMessageSquareIcon className="size-3" />
          ) : (
            <BotIcon className="size-3" />
          )}
          {c.status === 'comments' && <span className="text-[10px] font-semibold">{c.unresolved}</span>}
        </span>
      )}
    </span>
  );
}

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
          const approved = youFirst(p.approvedBy, d.me);
          const previously = youFirst(p.previouslyApprovedBy, d.me);
          return (
            <div
              key={p.url}
              className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent"
              title={[
                `${p.repo} #${p.number}: ${p.title}`,
                approved.length ? `Approved by ${approved.join(', ')}` : '',
                previously.length ? `Previously approved by ${previously.join(', ')}, new commits since` : '',
              ]
                .filter(Boolean)
                .join('\n')}
            >
              {mine ? (
                <CircleCheckIcon className="size-3.5 shrink-0 text-emerald-500" />
              ) : (
                <GitPullRequestIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{p.title}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  <PrStatus p={p} />{' '}
                  {approved.length > 0 && (
                    <span className="font-medium text-emerald-600 dark:text-emerald-400">
                      <CheckIcon className="inline size-3 align-middle" /> {approved.join(', ')} ·{' '}
                    </span>
                  )}
                  {previously.length > 0 && (
                    <span>
                      <HistoryIcon className="inline size-3 align-middle" /> {previously.join(', ')} ·{' '}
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
              <Button
                variant="ghost"
                size="xs"
                title="Ignore this pull request"
                aria-label={`Ignore ${p.repo} #${p.number}`}
                onClick={() => void ignorePrs([p.url])}
              >
                <EyeOffIcon />
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
