import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CircleAlertIcon,
  CodeIcon,
  ExternalLinkIcon,
  GitForkIcon,
  InfoIcon,
  RotateCcwIcon,
  ShieldQuestionIcon,
  SquareIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { get, post, timeAgo, useEvents, useLoad } from '../api';
import type { ChatMessage, McpStatus, RunMeta, RunSnapshot } from '../types';
import { Composer } from './Composer';
import { LivePanel } from './LivePanel';
import { Markdown } from './Markdown';
import { EffortSelect, type ModelChoice, ModelSelect, effortLabel, useModelName, useModels } from './ModelSelect';
import { usePastedImages } from './PastedImages';
import { ServersMenu } from './ServersMenu';

const ACTIVE = ['queued', 'running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking', 'needsInput'];
const BUSY = ['running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking'];

/** What the message box of each chat holds while another one is shown; a fork starts with the message it was forked at. */
const drafts = new Map<string, { text: string; images: string[] }>();

const imageUrl = (runId: string, name: string): string => `/api/runs/${runId}/images/${encodeURIComponent(name)}`;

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

export interface Checkpoints {
  /** Restoring needs the chat to be between turns. */
  canRestore: boolean;
  restore: (m: ChatMessage) => void;
  fork: (m: ChatMessage) => void;
}

const CHECKPOINT_ACTION =
  'flex cursor-pointer items-center rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent';

function CheckpointBar({ m, checkpoints }: { m: ChatMessage; checkpoints: Checkpoints }) {
  return (
    <div className="flex items-center gap-1 text-xs text-muted-foreground opacity-0 transition-opacity group-hover/cp:opacity-100 focus-within:opacity-100">
      <span className="h-px flex-1 bg-border" />
      <button
        type="button"
        data-slot="checkpoint-action"
        className={CHECKPOINT_ACTION}
        disabled={!checkpoints.canRestore}
        title={
          checkpoints.canRestore ? 'Remove this message and everything after it, and put it back in the message box' : 'Stop the chat to restore a checkpoint'
        }
        onClick={() => checkpoints.restore(m)}
      >
        Restore checkpoint
      </button>
      <span aria-hidden>·</span>
      <button
        type="button"
        data-slot="checkpoint-action"
        className={CHECKPOINT_ACTION}
        title="Fork: a new chat with the conversation before this message"
        aria-label="Fork from here"
        onClick={() => checkpoints.fork(m)}
      >
        <GitForkIcon className="size-3.5" />
      </button>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export function Transcript({
  runId,
  messages,
  showThoughts,
  checkpoints,
}: {
  runId: string;
  messages: ChatMessage[];
  showThoughts: boolean;
  checkpoints?: Checkpoints;
}) {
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
        const bubble = (
          <div key={i} className={`bubble ${m.role}`}>
            {m.role === 'agent' ? <Markdown text={m.text} /> : m.text && <div className="whitespace-pre-wrap">{m.text}</div>}
            {m.images?.length ? (
              <div className="mt-2 flex flex-wrap gap-2">
                {m.images.map((name) => {
                  const src = imageUrl(runId, name);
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
        return m.role === 'user' && checkpoints ? (
          <div key={i} className="group/cp flex flex-col gap-1">
            <CheckpointBar m={m} checkpoints={checkpoints} />
            {bubble}
          </div>
        ) : (
          bubble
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
  /** Chat whose draft is in the message box; each chat keeps its own. */
  const shown = useRef<string>(undefined);
  const typed = useRef({ text, images: pasted.images });
  typed.current = { text, images: pasted.images };

  useEffect(() => {
    setSnapshot(undefined);
    setMessages([]);
    load();
    if (shown.current === id) {
      return;
    }
    if (shown.current) {
      const { text: left, images } = typed.current;
      if (left.trim() || images.length) {
        drafts.set(shown.current, { text: left, images: images.map((i) => i.url) });
      }
    }
    shown.current = id;
    const draft = drafts.get(id);
    drafts.delete(id);
    setText(draft?.text ?? '');
    pasted.clear();
    if (draft?.images.length) {
      pasted.load(draft.images);
    }
  }, [id]);

  function load(): void {
    get<{ snapshot: RunSnapshot; transcript: ChatMessage[] }>(`/api/runs/${id}`)
      .then((d) => {
        setSnapshot(d.snapshot);
        setMessages(d.transcript);
      })
      .catch((e: Error) => setError(e.message));
  }

  useEvents('run', (e) => {
    const d = e.data as { snapshot?: RunSnapshot; messages?: { i: number; m: ChatMessage }[]; id?: string; reset?: boolean };
    if (d.snapshot?.id !== id) {
      return;
    }
    if (d.reset) {
      load();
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

  const updateSettings = (patch: ChatSettings): void => {
    setError(undefined);
    setSnapshot((s) => s && { ...s, meta: { ...s.meta, ...patch } });
    post<RunSnapshot>(`/api/runs/${id}/settings`, patch)
      .then(setSnapshot)
      .catch((e: Error) => {
        setError(e.message);
        load();
      });
  };

  const checkpoints: Checkpoints = {
    canRestore: !!snapshot && !ACTIVE.includes(snapshot.status),
    restore: (m) => {
      if (!confirm('Restore this checkpoint? This message and everything after it leave the chat; the message goes back in the box so you can edit it.')) {
        return;
      }
      setError(undefined);
      post<{ snapshot: RunSnapshot; transcript: ChatMessage[] }>(`/api/runs/${id}/restore`, { ts: m.ts })
        .then((d) => {
          setSnapshot(d.snapshot);
          setMessages(d.transcript);
          setText(m.text);
          pasted.clear();
          if (m.images?.length) {
            pasted.load(m.images.map((name) => imageUrl(id, name)));
          }
        })
        .catch((e: Error) => setError(e.message));
    },
    fork: (m) => {
      setError(undefined);
      post<RunSnapshot>(`/api/runs/${id}/fork`, { ts: m.ts })
        .then((next) => {
          drafts.set(next.id, { text: m.text, images: (m.images ?? []).map((name) => imageUrl(next.id, name)) });
          onOpenRun?.(next.id);
        })
        .catch((e: Error) => setError(e.message));
    },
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
                <button
                  type="button"
                  data-slot="path"
                  className="cursor-pointer font-mono hover:text-foreground"
                  title="Copy path"
                  onClick={() => void navigator.clipboard.writeText(m.hostPath!)}
                >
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
                <a
                  href={inNewWindow(m.workFolderUrl)}
                  className="no-underline hover:no-underline"
                  title="The agent's scripts, results and copies. Needs the Dev Containers extension"
                >
                  <CodeIcon /> Agent folder
                </a>
              </Button>
            )}
            {m.vscodeUrl && (
              <Button size="sm" variant={m.implementMode === 'vscode' ? 'default' : 'outline'} asChild>
                <a
                  href={inNewWindow(m.vscodeUrl)}
                  className="no-underline hover:no-underline"
                  title={
                    m.hostPath || m.vscodeUrl.startsWith('vscode://file/')
                      ? 'Opens the folder in VS Code on your computer'
                      : 'Needs the Dev Containers extension'
                  }
                >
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
              <Button
                variant="outline"
                size="sm"
                title="Start the same task again as a new run"
                onClick={() => confirm('Start this task again as a new run?') && void restart()}
              >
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
            <div
              className="h-1.5 w-40 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuemax={m.progress.total}
              aria-valuenow={m.progress.done ?? 0}
            >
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
        <Transcript runId={id} messages={messages} showThoughts={showThoughts} checkpoints={snapshot.kind === 'chat' && onOpenRun ? checkpoints : undefined} />
        {active && snapshot.status !== 'needsInput' && (
          <div className="now mx-auto flex w-full max-w-4xl items-center gap-2 text-muted-foreground">
            <Spinner className="size-3.5" /> {snapshot.activity ? `Now: ${snapshot.activity}` : 'Working...'}
          </div>
        )}
        <div ref={bottom} />
      </div>
      {snapshot.permission && (
        <div className="px-5 pt-3 *:mx-auto *:max-w-4xl">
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
        <div className="px-5 pt-3 *:mx-auto *:max-w-4xl">
          <Alert variant="info">
            <InfoIcon />
            <AlertDescription>The agent is waiting for your answer below.</AlertDescription>
          </Alert>
        </div>
      )}
      {error && (
        <div className="px-5 pt-3 *:mx-auto *:max-w-4xl">
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      <div className="composer">
        <Composer
          value={text}
          onChange={setText}
          pasted={pasted}
          placeholder={
            snapshot.kind === 'chat'
              ? 'Ask a follow-up question... (Enter to send, Shift+Enter for a new line, paste images)'
              : active
                ? 'Answer or give instructions to the agent...'
                : 'Continue the conversation: the agent picks up from this transcript...'
          }
          onSend={() => void send()}
          onStop={active ? () => void post(`/api/runs/${id}/stop`).catch((e: Error) => setError(e.message)) : undefined}
          controls={snapshot.kind === 'chat' && <ChatServers meta={m} update={updateSettings} />}
          info={
            snapshot.kind === 'chat' && !m.engine?.startsWith('api:') ? (
              <ChatModel meta={m} update={updateSettings} />
            ) : (
              <RunModel model={m.model} effort={m.effort} engine={m.engine} />
            )
          }
        />
      </div>
    </div>
  );
}

type ChatSettings = Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>>;

const NEXT_MESSAGE = 'Changes apply from your next message';

function ChatServers({ meta, update }: { meta: RunMeta; update: (patch: ChatSettings) => void }) {
  const servers = useLoad<McpStatus[]>('/api/mcp');
  const listed = (servers.data ?? []).filter((s) => s.enabled || meta.servers.includes(s.name));
  return (
    <ServersMenu
      servers={listed}
      chosen={meta.servers.filter((n) => listed.some((s) => s.name === n))}
      environment={meta.environment ?? ''}
      title={`MCP servers of this chat. ${NEXT_MESSAGE}.`}
      onChange={(names, environment) => update({ servers: names, environment })}
    />
  );
}

function ChatModel({ meta, update }: { meta: RunMeta; update: (patch: ChatSettings) => void }) {
  const view = useModels(meta.engine ?? '');
  const info = view?.models.find((x) => x.id === meta.model);
  const choice: ModelChoice = {
    model: meta.model ?? '',
    setModel: (model) => update({ model }),
    models: view?.models,
    defaultId: view?.defaultId,
    error: view?.error,
    unavailable: !view,
    effort: meta.effort ?? '',
    setEffort: (effort) => update({ effort }),
    efforts: info?.efforts,
    defaultEffort: info?.defaultEffort,
  };
  return (
    <span className="flex items-center gap-1" title={NEXT_MESSAGE}>
      <ModelSelect variant="ghost" choice={choice} />
      <EffortSelect variant="ghost" choice={choice} />
    </span>
  );
}

function RunModel({ model, effort, engine }: { model?: string; effort?: string; engine?: string }) {
  const name = useModelName(model, engine ?? '');
  if (!name) {
    return null;
  }
  return (
    <span className="px-1.5 text-xs text-muted-foreground" title="Model and reasoning effort of this conversation">
      {name}
      {effort && ` · ${effortLabel(effort)}`}
    </span>
  );
}
