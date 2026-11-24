import { ArchiveIcon, ArchiveRestoreIcon, CircleAlertIcon, CodeIcon, ExternalLinkIcon, InfoIcon, RotateCcwIcon, SendIcon, ShieldQuestionIcon, SquareIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { get, post, timeAgo, useEvents } from '../api';
import type { ChatMessage, RunSnapshot } from '../types';
import { LivePanel } from './LivePanel';
import { Markdown } from './Markdown';
import { PastedImageStrip, usePastedImages } from './PastedImages';

const ACTIVE = ['queued', 'running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking', 'needsInput'];
const BUSY = ['running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking'];

/** Stored runs may predate `windowId=_blank`; without it VS Code reuses the focused window. */
function inNewWindow(url: string): string {
  return /[?&]windowId=/.test(url) ? url : `${url}${url.includes('?') ? '&' : '?'}windowId=_blank`;
}

function statusVariant(status: string): BadgeVariant {
  if (status === 'done') {
    return 'success';
  }
  if (status === 'failed') {
    return 'destructive';
  }
  if (status === 'needsInput') {
    return 'warning';
  }
  return BUSY.includes(status) ? 'info' : 'secondary';
}

function outcomeVariant(outcome: string): BadgeVariant {
  if (outcome === 'passed') {
    return 'success';
  }
  if (outcome === 'failed') {
    return 'destructive';
  }
  return outcome === 'blocked' || outcome === 'partial' ? 'warning' : 'secondary';
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge variant={statusVariant(status)}>{status === 'needsInput' ? 'needs input' : status}</Badge>;
}

function ToolRow({ m }: { m: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const t = m.tool!;
  const ms = t.endedAt ? t.endedAt - t.startedAt : undefined;
  return (
    <div className={`tool tool-${t.status}`}>
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <span className={`dot dot-${t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'err' : 'run'}`} />
        <span className="tool-cat">{t.category}</span>
        <span className="tool-title">{t.title}</span>
        {t.detail && <span className="min-w-0 flex-1 truncate text-muted-foreground">{t.detail}</span>}
        <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{ms !== undefined ? `${(ms / 1000).toFixed(1)}s` : t.status}</span>
      </div>
      {open && (
        <div className="tool-body">
          {t.detail && <pre className="whitespace-pre-wrap break-words font-mono">{t.detail}</pre>}
          {t.output && <pre className="whitespace-pre-wrap break-words font-mono">{t.output}</pre>}
        </div>
      )}
    </div>
  );
}

export function Transcript({ runId, messages, showThoughts }: { runId: string; messages: ChatMessage[]; showThoughts: boolean }) {
  return (
    <div className="transcript">
      {messages.map((m, i) => {
        if (m.role === 'tool' && m.tool) {
          return <ToolRow key={i} m={m} />;
        }
        if (m.role === 'thought') {
          return showThoughts ? (
            <div key={i} className="thought">
              {m.text}
            </div>
          ) : null;
        }
        if (m.role === 'system') {
          return (
            <div key={i} className="system">
              {m.text}
            </div>
          );
        }
        return (
          <div key={i} className={`bubble ${m.role}`}>
            {m.role === 'agent' ? <Markdown text={m.text} /> : m.text && <div className="whitespace-pre-wrap">{m.text}</div>}
            {m.images?.length ? (
              <div className="mt-2 flex flex-wrap gap-2">
                {m.images.map((name) => {
                  const src = `/api/runs/${runId}/images/${encodeURIComponent(name)}`;
                  return (
                    <a key={name} href={src} target="_blank" rel="noreferrer">
                      <img src={src} alt="attached image" className="max-h-48 max-w-full rounded border" />
                    </a>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** Live view of a run: transcript, question/permission prompts, message box and stop button. */
export function RunPanel({ id, compact, onOpenRun }: { id: string; compact?: boolean; onOpenRun?: (id: string) => void }) {
  const [snapshot, setSnapshot] = useState<RunSnapshot>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [error, setError] = useState<string>();
  const [text, setText] = useState('');
  const pasted = usePastedImages();
  const [showThoughts, setShowThoughts] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    setSnapshot(undefined);
    setMessages([]);
    get<{ snapshot: RunSnapshot; transcript: ChatMessage[] }>(`/api/runs/${id}`)
      .then((d) => {
        setSnapshot(d.snapshot);
        setMessages(d.transcript);
      })
      .catch((e: Error) => setError(e.message));
  }, [id]);

  useEvents('run', (e) => {
    const d = e.data as { snapshot?: RunSnapshot; messages?: { i: number; m: ChatMessage }[]; id?: string };
    if (d.snapshot?.id !== id) {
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

  useEffect(() => {
    if (stick.current) {
      bottom.current?.scrollIntoView({ block: 'end' });
    }
  }, [messages]);

  const send = async (): Promise<void> => {
    if (!text.trim() && !pasted.images.length) {
      return;
    }
    const value = text;
    const images = pasted.payload();
    setText('');
    pasted.clear();
    try {
      await post(`/api/runs/${id}/message`, { text: value, images });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const restart = async (): Promise<void> => {
    setError(undefined);
    try {
      const next = await post<RunSnapshot>(`/api/runs/${id}/restart`);
      onOpenRun?.(next.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (error && !snapshot) {
    return (
      <Alert variant="destructive" className="m-5 w-auto">
        <CircleAlertIcon />
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }
  if (!snapshot) {
    return (
      <div className="flex items-center gap-2 p-5 text-sm text-muted-foreground">
        <Spinner /> Loading...
      </div>
    );
  }
  const active = ACTIVE.includes(snapshot.status);
  const m = snapshot.meta;
  return (
    <div className="run-panel">
      {!compact && (
        <div className="run-head">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3 className="truncate text-base font-semibold">{snapshot.title}</h3>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <StatusBadge status={snapshot.status} />
              <span>{snapshot.kind}</span>
              <span>engine: {m.engine}</span>
              {m.agent && <span>agent: {m.agent}</span>}
              {m.environment && <span>env: {m.environment}</span>}
              {m.branch && <span className="font-mono">branch: {m.branch}</span>}
              {m.workItemUrl && (
                <a href={m.workItemUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
                  #{m.workItemId} <ExternalLinkIcon className="size-3" />
                </a>
              )}
              {m.prUrl && (
                <a href={m.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
                  pull request <ExternalLinkIcon className="size-3" />
                </a>
              )}
              {m.hostPath && (
                <button type="button" data-slot="path" className="cursor-pointer font-mono hover:text-foreground" title="Copy path" onClick={() => void navigator.clipboard.writeText(m.hostPath!)}>
                  {m.hostPath}
                </button>
              )}
              {m.pageUrl && (
                <a href={m.pageUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
                  page <ExternalLinkIcon className="size-3" />
                </a>
              )}
              {m.outcome && <Badge variant={outcomeVariant(m.outcome)}>{m.outcome}</Badge>}
              <span>{timeAgo(snapshot.createdAt)}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {m.workFolderUrl && m.workFolderUrl !== m.vscodeUrl && (
              <Button size="sm" variant="outline" asChild>
                <a href={inNewWindow(m.workFolderUrl)} className="no-underline hover:no-underline" title="The agent's scripts, results and copies. Needs the Dev Containers extension">
                  <CodeIcon /> Agent folder
                </a>
              </Button>
            )}
            {m.vscodeUrl && (
              <Button size="sm" variant={m.implementMode === 'vscode' ? 'default' : 'outline'} asChild>
                <a href={inNewWindow(m.vscodeUrl)} className="no-underline hover:no-underline" title={m.hostPath || m.vscodeUrl.startsWith('vscode://file/') ? 'Opens the folder in VS Code on your computer' : 'Needs the Dev Containers extension'}>
                  <CodeIcon /> Open in VS Code
                </a>
              </Button>
            )}
            <Label className="text-xs font-normal text-muted-foreground">
              <Checkbox checked={showThoughts} onCheckedChange={(v) => setShowThoughts(v === true)} /> thoughts
            </Label>
            {active && (
              <Button variant="destructive" size="sm" onClick={() => void post(`/api/runs/${id}/stop`)}>
                <SquareIcon /> Stop
              </Button>
            )}
            {!active && onOpenRun && ['test', 'implement', 'subtask'].includes(snapshot.kind) && m.workItemId && (
              <Button variant="outline" size="sm" title="Start the same task again as a new run" onClick={() => confirm('Start this task again as a new run?') && void restart()}>
                <RotateCcwIcon /> Restart task
              </Button>
            )}
            {!active && (
              <Button
                variant="outline"
                size="sm"
                title={m.archived ? 'Show it in the Sessions panel again' : 'Hide it from the Sessions panel (the archive button there shows it again)'}
                onClick={() => void post('/api/runs/archive', { ids: [id], archived: !m.archived }).catch((e: Error) => setError(e.message))}
              >
                {m.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />} {m.archived ? 'Unarchive' : 'Archive'}
              </Button>
            )}
          </div>
        </div>
      )}
      {m.progress && active && (
        <div className="progress">
          <span>{m.progress.text}</span>
          {m.progress.total ? (
            <div className="h-1.5 w-40 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemax={m.progress.total} aria-valuenow={m.progress.done ?? 0}>
              <div className="h-full bg-primary transition-all" style={{ width: `${Math.min(100, ((m.progress.done ?? 0) / m.progress.total) * 100)}%` }} />
            </div>
          ) : null}
        </div>
      )}
      <LivePanel runId={id} active={active} />
      <div
        className="run-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <Transcript runId={id} messages={messages} showThoughts={showThoughts} />
        {active && snapshot.status !== 'needsInput' && (
          <div className="now mx-auto flex w-full max-w-4xl items-center gap-2 text-muted-foreground">
            <Spinner className="size-3.5" /> {snapshot.activity ? `Now: ${snapshot.activity}` : 'Working...'}
          </div>
        )}
        <div ref={bottom} />
      </div>
      {snapshot.permission && (
        <div className="px-5 pt-3">
          <Alert variant="warning">
            <ShieldQuestionIcon />
            <AlertDescription className="gap-3">
              <div className="whitespace-pre-wrap text-foreground">{snapshot.permission.text}</div>
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void post(`/api/runs/${id}/permission`, { id: snapshot.permission!.id, allow: true })}>
                  Allow
                </Button>
                <Button size="sm" variant="outline" onClick={() => void post(`/api/runs/${id}/permission`, { id: snapshot.permission!.id, allow: false })}>
                  Deny
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        </div>
      )}
      {snapshot.question && !snapshot.permission && (
        <div className="px-5 pt-3">
          <Alert variant="info">
            <InfoIcon />
            <AlertDescription>The agent is waiting for your answer below.</AlertDescription>
          </Alert>
        </div>
      )}
      {error && (
        <div className="px-5 pt-3">
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      {(pasted.images.length > 0 || pasted.error) && (
        <div className="flex flex-col gap-2 border-t px-5 pt-3">
          <PastedImageStrip images={pasted.images} onRemove={pasted.remove} />
          {pasted.error && <span className="text-xs text-destructive">{pasted.error}</span>}
        </div>
      )}
      <div className="composer">
        <Textarea
          className="min-h-0 flex-1 resize-none"
          value={text}
          placeholder={snapshot.kind === 'chat' ? 'Ask a follow-up question... (Enter to send, Shift+Enter for a new line, paste images)' : active ? 'Answer or give instructions to the agent...' : 'Continue the conversation: the agent picks up from this transcript...'}
          onChange={(e) => setText(e.target.value)}
          onPaste={pasted.onPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={2}
        />
        <Button onClick={() => void send()} disabled={!text.trim() && !pasted.images.length}>
          <SendIcon /> Send
        </Button>
      </div>
    </div>
  );
}
