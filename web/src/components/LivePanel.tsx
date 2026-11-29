import { ChevronDownIcon, ChevronRightIcon, GlobeIcon, TerminalIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { get, timeAgo, useEvents } from '../api';

interface BrowserFrame {
  n: number;
  at: number;
  action: string;
  detail?: string;
  mimeType: string;
  /** Inline image (demo mode); otherwise the frame is served by the run's browser endpoint. */
  src?: string;
}

const POLL_MS = 1500;
const MAX_CONSOLE_CHARS = 400_000;
/** Expanded or collapsed, shared by every session and kept across reloads. */
const OPEN_KEY = 'orrery:liveView.open';

/** What the agent is doing right now: its browser (a screenshot after each action) and the output of commands it runs through `orrery-live`. */
export function LivePanel({ runId, active }: { runId: string; active: boolean }) {
  const [frames, setFrames] = useState<BrowserFrame[]>([]);
  const [pinned, setPinned] = useState<number>();
  const [consoleText, setConsoleText] = useState('');
  const [tab, setTab] = useState<'browser' | 'console'>();
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) !== 'false');
  const offset = useRef(0);
  const consoleBox = useRef<HTMLPreElement>(null);
  const followConsole = useRef(true);

  useEffect(() => {
    setFrames([]);
    setPinned(undefined);
    setConsoleText('');
    offset.current = 0;
    get<BrowserFrame[]>(`/api/runs/${runId}/browser`)
      .then(setFrames)
      .catch(() => undefined);
  }, [runId]);

  useEvents('live.browser', (e) => {
    const d = e.data as { id: string; frame: BrowserFrame };
    if (d.id === runId) {
      setFrames((prev) => [...prev, d.frame]);
    }
  });

  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const r = await get<{ offset: number; text: string; skipped: boolean }>(`/api/runs/${runId}/console?offset=${offset.current}`).catch(() => undefined);
      if (cancelled || !r) {
        return;
      }
      offset.current = r.offset;
      if (r.text) {
        setConsoleText((prev) => {
          const next = (r.skipped ? '[earlier output not shown]\n' : prev) + r.text;
          return next.length > MAX_CONSOLE_CHARS ? next.slice(-MAX_CONSOLE_CHARS) : next;
        });
      }
    };
    void poll();
    const timer = active ? setInterval(() => void poll(), POLL_MS) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [runId, active]);

  useEffect(() => localStorage.setItem(OPEN_KEY, String(open)), [open]);

  useEffect(() => {
    if (followConsole.current && consoleBox.current) {
      consoleBox.current.scrollTop = consoleBox.current.scrollHeight;
    }
  }, [consoleText, tab, open]);

  if (!frames.length && !consoleText) {
    return null;
  }
  const current = tab ?? (frames.length ? 'browser' : 'console');
  const frame = frames.find((f) => f.n === pinned) ?? frames[frames.length - 1];

  return (
    <div className="mx-5 mt-3 rounded-lg border bg-card">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <Button variant="ghost" size="icon-sm" aria-label={open ? 'Collapse the live view' : 'Expand the live view'} onClick={() => setOpen(!open)}>
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
        <span className="text-sm font-medium">Live view</span>
        {active && <span className="size-2 animate-pulse rounded-full bg-red-500" title="Updating while the agent works" />}
        <div className="ml-2 flex gap-1">
          <Button size="sm" variant={current === 'browser' ? 'secondary' : 'ghost'} disabled={!frames.length} onClick={() => setTab('browser')}>
            <GlobeIcon /> Browser {frames.length > 0 && <Badge variant="outline">{frames.length}</Badge>}
          </Button>
          <Button size="sm" variant={current === 'console' ? 'secondary' : 'ghost'} disabled={!consoleText} onClick={() => setTab('console')}>
            <TerminalIcon /> Console
          </Button>
        </div>
        {current === 'browser' && pinned !== undefined && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => setPinned(undefined)}>
            Follow latest
          </Button>
        )}
      </div>
      {open && current === 'browser' && frame && (
        <div className="flex flex-col gap-2 p-3">
          <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{frame.action}</span>
            {frame.detail && <span className="min-w-0 max-w-full truncate font-mono">{frame.detail}</span>}
            <span>
              #{frame.n} · {timeAgo(frame.at)}
            </span>
          </div>
          <img
            src={frame.src ?? `/api/runs/${runId}/browser/${frame.n}`}
            alt={`Browser after ${frame.action}`}
            className="max-h-[40vh] w-full rounded-md border bg-muted object-contain"
          />
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {frames.slice(-40).map((f) => (
              <button
                key={f.n}
                type="button"
                data-slot="frame-thumb"
                title={`${f.action}${f.detail ? `: ${f.detail}` : ''}`}
                className={cn(
                  'shrink-0 overflow-hidden rounded border-2 border-transparent opacity-70 hover:opacity-100',
                  f.n === frame.n && 'border-primary opacity-100',
                )}
                onClick={() => setPinned(f.n === frames[frames.length - 1].n ? undefined : f.n)}
              >
                <img src={f.src ?? `/api/runs/${runId}/browser/${f.n}`} alt="" loading="lazy" className="h-14 w-24 object-cover" />
              </button>
            ))}
          </div>
        </div>
      )}
      {open && current === 'console' && (
        <pre
          ref={consoleBox}
          className="m-0 max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded-b-lg bg-black p-3 font-mono text-xs leading-relaxed text-zinc-200"
          onScroll={(e) => {
            const el = e.currentTarget;
            followConsole.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {consoleText}
        </pre>
      )}
    </div>
  );
}
