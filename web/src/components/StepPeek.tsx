import { TerminalIcon } from 'lucide-react';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { get, useEvents } from '../api';
import type { ChatMessage, RunSnapshot } from '../types';

const SHOWN = 6;
const CONSOLE_LINES = 6;
const POLL_MS = 1500;
const ENDED = ['done', 'failed', 'stopped', 'idle'];

interface StepPeekProps {
  /** Latest agent run of the step, if it has one. */
  runId?: string;
  title: string;
  status: string;
  detail?: string;
  error?: string;
  style?: CSSProperties;
}

/** Live preview of a step while the pointer is on it: what its agent did last, its console and its browser. */
export function StepPeek({ runId, title, status, detail, error, style }: StepPeekProps) {
  const [snapshot, setSnapshot] = useState<RunSnapshot>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [consoleTail, setConsoleTail] = useState('');
  const [frame, setFrame] = useState<{ n: number; src?: string }>();
  const offset = useRef(0);
  const active = !!snapshot && !ENDED.includes(snapshot.status);

  useEffect(() => {
    if (!runId) {
      return;
    }
    get<{ snapshot: RunSnapshot; transcript: ChatMessage[] }>(`/api/runs/${runId}`)
      .then((d) => {
        setSnapshot(d.snapshot);
        setMessages(d.transcript);
      })
      .catch(() => undefined);
    get<{ n: number; src?: string }[]>(`/api/runs/${runId}/browser`)
      .then((frames) => setFrame(frames[frames.length - 1]))
      .catch(() => undefined);
  }, [runId]);

  useEvents('run', (e) => {
    const d = e.data as { snapshot?: RunSnapshot; messages?: { i: number; m: ChatMessage }[] };
    if (!runId || d.snapshot?.id !== runId) {
      return;
    }
    setSnapshot(d.snapshot);
    if (d.messages?.length) {
      setMessages((prev) => {
        const next = prev.slice();
        for (const { i, m } of d.messages!) {
          next[i] = m;
        }
        return next.filter(Boolean);
      });
    }
  });

  useEvents('live.browser', (e) => {
    const d = e.data as { id: string; frame: { n: number; src?: string } };
    if (d.id === runId) {
      setFrame(d.frame);
    }
  });

  useEffect(() => {
    if (!runId) {
      return;
    }
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const r = await get<{ offset: number; text: string }>(`/api/runs/${runId}/console?offset=${offset.current}`).catch(() => undefined);
      if (cancelled || !r) {
        return;
      }
      offset.current = r.offset;
      if (r.text) {
        setConsoleTail((prev) => (prev + r.text).split('\n').filter(Boolean).slice(-CONSOLE_LINES).join('\n'));
      }
    };
    void poll();
    const timer = active ? setInterval(() => void poll(), POLL_MS) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [runId, active]);

  const recent = messages.filter((m) => m.role === 'tool' || m.role === 'agent' || m.role === 'system').slice(-SHOWN);

  return (
    <div
      role="tooltip"
      data-slot="step-peek"
      style={style}
      // Display only: the pointer goes through to whatever is under it.
      className="pointer-events-none fixed z-50 flex w-[26rem] flex-col gap-2 rounded-lg border bg-popover p-3 text-xs text-popover-foreground shadow-lg"
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
        <span className="text-muted-foreground">{status}</span>
      </div>
      {error && <p className="text-destructive">{error}</p>}
      {detail && !error && <p className="text-muted-foreground">{detail}</p>}
      {runId && !snapshot && (
        <span className="flex items-center gap-2 text-muted-foreground">
          <Spinner className="size-3" /> Loading the agent run...
        </span>
      )}
      {active && snapshot && (
        <div className="flex items-center gap-2 font-medium">
          <Spinner className="size-3 shrink-0" />
          <span className="min-w-0 truncate">{snapshot.activity ? `Now: ${snapshot.activity}` : (snapshot.meta.progress?.text ?? 'Working...')}</span>
        </div>
      )}
      {recent.length > 0 && (
        <ol className="flex flex-col gap-1 border-t pt-2">
          {recent.map((m, i) => (
            <li key={i} className="flex min-w-0 items-start gap-1.5">
              {m.tool ? (
                <>
                  <span
                    className={cn(
                      'mt-1 size-1.5 shrink-0 rounded-full',
                      m.tool.status === 'completed' ? 'bg-emerald-500' : m.tool.status === 'failed' ? 'bg-rose-500' : 'bg-sky-500',
                    )}
                  />
                  <span className="shrink-0 text-muted-foreground">{m.tool.category}</span>
                  <span className="min-w-0 truncate" title={m.tool.detail ?? m.tool.title}>
                    {m.tool.detail && !m.tool.detail.startsWith('{') ? m.tool.detail : m.tool.title}
                  </span>
                </>
              ) : (
                <span className={cn('line-clamp-2 min-w-0', m.role === 'system' && 'text-muted-foreground')}>{m.text}</span>
              )}
            </li>
          ))}
        </ol>
      )}
      {consoleTail && (
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1 text-muted-foreground">
            <TerminalIcon className="size-3" /> Console
          </span>
          <pre className="m-0 max-h-28 overflow-hidden whitespace-pre-wrap break-words rounded bg-black p-2 font-mono text-[11px] leading-snug text-zinc-200">
            {consoleTail}
          </pre>
        </div>
      )}
      {frame !== undefined && runId && (
        <img
          src={frame.src ?? `/api/runs/${runId}/browser/${frame.n}`}
          alt="The agent's browser now"
          className="max-h-40 w-full rounded border object-contain"
        />
      )}
      {!runId && !detail && !error && <p className="text-muted-foreground">No agent works on this step.</p>}
      <span className="text-[10px] text-muted-foreground">Click the step for details.</span>
    </div>
  );
}
