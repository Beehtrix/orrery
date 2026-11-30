import path from 'node:path';
import type { EngineId, EngineSession, PermissionCall, PromptImage, ReviewResult, SessionEvent, TestFinding, TestOutcome } from '../engine/types.js';
import type { RunOwner } from '../worker.js';
import { ToolConsole } from './live.js';
import { type ToolActivity, applyToolUpdate, describeActivity } from './toolActivity.js';

export type RunKind = 'chat' | 'implement' | 'subtask' | 'test' | 'automation' | 'monitoring' | 'fix' | 'autopilot' | 'publish' | 'compare';
/** container = agent in its own checkout (host folder when mounted, else a worktree in the data volume); local = same, always in your mounted folder; vscode = prepared for you to run in VS Code. */
export type ImplementMode = 'container' | 'local' | 'vscode';
export type RunStatus =
  'queued' | 'running' | 'coding' | 'reviewing' | 'fixing' | 'publishing' | 'testing' | 'subtasking' | 'needsInput' | 'idle' | 'done' | 'failed' | 'stopped';

export const ACTIVE: RunStatus[] = ['queued', 'running', 'coding', 'reviewing', 'fixing', 'publishing', 'testing', 'subtasking', 'needsInput'];

export interface ChatMessage {
  role: 'agent' | 'user' | 'system' | 'tool' | 'thought';
  text: string;
  ts: number;
  tool?: ToolActivity;
  /** File names of the images attached to a user message (GET /api/runs/:id/images/:name). */
  images?: string[];
}

export interface UserMessage {
  text: string;
  images: PromptImage[];
}

export interface RunMeta {
  engine: EngineId;
  servers: string[];
  aliases?: Record<string, string>;
  model?: string;
  /** Reasoning effort of the model. */
  effort?: string;
  agent?: string;
  cwd: string;
  environment?: string;
  /** Azure DevOps area the run was started for, so the task can be restarted. */
  areaName?: string;
  writePolicy?: 'deny' | 'ask' | 'allow';
  workItemId?: number;
  workItemUrl?: string;
  workItemTitle?: string;
  workItemType?: string;
  /** Story of a task run, so the sessions tree groups tasks under it. */
  workItemParent?: { id: number; title?: string; type?: string; url?: string };
  /** Hidden from the sessions tree until archived runs are shown. */
  archived?: boolean;
  /** Chat this one was forked from; the sessions tree shows it under that chat. */
  forkOf?: string;
  /** When the user last wrote; chats quiet for days fold away in the tree. */
  lastUserAt?: number;
  /** Subtask run started by sprint pre-tasking: no human in the loop. */
  auto?: boolean;
  /** Extra guidance the user gave before a manual subtask run started. */
  instructions?: string;
  /** User story tasking: what the run does and the dev tasks before it, to post the marker comment once tasks exist. */
  tasking?: { mode: 'tasking' | 'placeholder'; before: { id: number; title: string }[]; placeholderId?: number; marked?: boolean };
  repo?: string;
  branch?: string;
  baseBranch?: string;
  implementMode?: ImplementMode;
  /** Windows path of a checkout in the mounted host folder. */
  hostPath?: string;
  vscodeUrl?: string;
  /** The agent's working folder, when vscodeUrl points at the code under test instead. */
  workFolderUrl?: string;
  promptFile?: string;
  prUrl?: string;
  /** Set once the pull request is merged or closed, so it is no longer watched. */
  prFinal?: 'merged' | 'closed';
  pageUrl?: string;
  outcome?: TestOutcome;
  findings?: TestFinding[];
  summary?: string;
  automationId?: string;
  /** Model comparison this run is a candidate (or the judge) of. */
  comparison?: { id: string; candidateId?: string; role: 'candidate' | 'judge' };
  monitoringReportId?: string;
  findingId?: string;
  progress?: { text: string; done?: number; total?: number };
  startedAt?: number;
  endedAt?: number;
  error?: string;
  /** Stopped by an app restart rather than by the user. */
  interrupted?: boolean;
  /** App process driving the run. */
  owner?: RunOwner;
}

export interface PendingPermission {
  id: string;
  text: string;
}

export interface RunSnapshot {
  id: string;
  kind: RunKind;
  title: string;
  status: RunStatus;
  meta: RunMeta;
  question?: string;
  permission?: PendingPermission;
  activity?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export class StoppedError extends Error {}

const MAX_TRANSCRIPT = 600;

export interface SessionFactory {
  (run: Run, opts: { agent?: string; readOnly?: boolean; instructions?: string }): Promise<EngineSession>;
}

/** One conversation or agent job: its transcript, status, pending question and engine sessions. */
export class Run {
  transcript: ChatMessage[] = [];
  question?: string;
  permission?: PendingPermission & { resolve: (allow: boolean) => void };
  review?: ReviewResult;
  /** Structured result of a monitoring run (submit_report). */
  report?: unknown;
  reported = false;
  stopped = false;
  createdAt = Date.now();
  updatedAt = Date.now();
  /** Chat runs keep their engine session between turns. */
  chatSession?: EngineSession;
  /** Chat settings changed since the session started: switch the model in it, or start a new one (MCP servers). */
  pendingSettings?: 'model' | 'restart';
  readonly sessions = new Set<EngineSession>();
  private replyResolver?: (message: UserMessage) => void;
  private queued: UserMessage[] = [];
  private streamingIndex = -1;
  private streamingRole: ChatMessage['role'] = 'agent';
  private toolIndex = new Map<string, number>();
  private changed = new Set<number>();
  private readonly toolConsole: ToolConsole;
  onChange?: (run: Run, changedIndexes: number[]) => void;

  constructor(
    readonly id: string,
    readonly kind: RunKind,
    public title: string,
    public status: RunStatus,
    public meta: RunMeta,
  ) {
    this.toolConsole = new ToolConsole(id);
  }

  snapshot(): RunSnapshot {
    const running = this.transcript
      .slice(-40)
      .flatMap((m) => (m.tool && (m.tool.status === 'pending' || m.tool.status === 'in_progress') ? [m.tool] : []))
      .at(-1);
    return {
      id: this.id,
      kind: this.kind,
      title: this.title,
      status: this.status,
      meta: this.meta,
      question: this.question,
      permission: this.permission ? { id: this.permission.id, text: this.permission.text } : undefined,
      activity: running ? describeActivity(running) : undefined,
      messageCount: this.transcript.length,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  get busy(): boolean {
    return ACTIVE.includes(this.status) && this.status !== 'queued';
  }

  setStatus(status: RunStatus): void {
    this.status = status;
    if (['done', 'failed', 'stopped'].includes(status)) {
      this.meta.endedAt = Date.now();
    }
    this.emit();
  }

  push(role: ChatMessage['role'], text: string, tool?: ToolActivity): void {
    this.transcript.push(tool ? { role, text, ts: Date.now(), tool } : { role, text, ts: Date.now() });
    if (this.transcript.length > MAX_TRANSCRIPT * 2) {
      this.transcript = this.transcript.slice(-MAX_TRANSCRIPT);
      this.streamingIndex = -1;
      this.toolIndex.clear();
      this.changed.clear();
    }
    this.changed.add(this.transcript.length - 1);
    this.emit();
  }

  emit(): void {
    this.updatedAt = Date.now();
    const indexes = [...this.changed];
    this.changed.clear();
    this.onChange?.(this, indexes);
  }

  noteQuestion(question: string): void {
    this.question = question;
    this.streamingIndex = -1;
    this.push('agent', `**Question:** ${question}`);
  }

  noteProgress(text: string, done?: number, total?: number): void {
    this.meta.progress = { text, done, total };
    this.push('system', `Progress: ${text}${done !== undefined && total !== undefined ? ` (${done}/${total})` : ''}`);
  }

  noteStatus(status: { summary: string; pullRequestUrl?: string; outcome?: TestOutcome; pageUrl?: string; findings?: TestFinding[] }): void {
    this.reported = true;
    this.meta.summary = status.summary;
    this.meta.prUrl = status.pullRequestUrl ?? this.meta.prUrl;
    this.meta.pageUrl = status.pageUrl ?? this.meta.pageUrl;
    this.meta.outcome = status.outcome ?? this.meta.outcome;
    this.meta.findings = status.findings ?? this.meta.findings;
    this.push(
      'system',
      `Status: ${status.summary}${status.pullRequestUrl ? `\nPull request: ${status.pullRequestUrl}` : ''}${status.pageUrl ? `\nPage: ${status.pageUrl}` : ''}`,
    );
  }

  /** Adds a user message to the transcript. */
  pushUser(text: string, images: PromptImage[] = []): void {
    this.meta.lastUserAt = Date.now();
    if (images.length) {
      this.transcript.push({ role: 'user', text, ts: Date.now(), images: images.map((i) => path.basename(i.path)) });
      this.changed.add(this.transcript.length - 1);
      this.emit();
    } else {
      this.push('user', text);
    }
  }

  /** A message from the UI: answers a waiting agent or is queued for the next turn. */
  sendUserMessage(text: string, images: PromptImage[] = []): boolean {
    this.pushUser(text, images);
    if (this.replyResolver) {
      const resolve = this.replyResolver;
      this.replyResolver = undefined;
      this.question = undefined;
      resolve({ text, images });
      return true;
    }
    this.queued.push({ text, images });
    return false;
  }

  takeQueued(): UserMessage | undefined {
    const all = this.queued.splice(0);
    return all.length ? { text: all.map((m) => m.text).join('\n\n'), images: all.flatMap((m) => m.images) } : undefined;
  }

  /** Drops the messages from `at` on; only between turns. */
  truncate(at: number): void {
    this.transcript = this.transcript.slice(0, at);
    this.streamingIndex = -1;
    this.toolIndex.clear();
    this.changed.clear();
    this.emit();
  }

  async askPermission(text: string): Promise<boolean> {
    const previous = this.status;
    return new Promise<boolean>((resolve) => {
      this.permission = {
        id: Math.random().toString(36).slice(2),
        text,
        resolve: (allow) => {
          this.permission = undefined;
          this.push('system', `${allow ? 'Allowed' : 'Denied'} by user: ${text}`);
          if (!this.stopped) {
            this.setStatus(previous);
          }
          resolve(allow);
        },
      };
      this.setStatus('needsInput');
    });
  }

  resolvePermission(id: string, allow: boolean): boolean {
    if (!this.permission || this.permission.id !== id) {
      return false;
    }
    this.permission.resolve(allow);
    return true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.replyResolver?.({ text: '', images: [] });
    this.permission?.resolve(false);
    await Promise.allSettled([...this.sessions].map((s) => s.cancel()));
    for (const s of this.sessions) {
      s.dispose();
    }
    this.sessions.clear();
    this.chatSession = undefined;
    this.setStatus('stopped');
  }

  throwIfStopped(): void {
    if (this.stopped) {
      throw new StoppedError();
    }
  }

  /** Runs one prompt, looping through human questions and queued messages. In chat mode the turn waits for a status report. */
  async turn(session: EngineSession, text: string, waitForReport = false, images: PromptImage[] = []): Promise<void> {
    let next: UserMessage | undefined = { text, images };
    while (next !== undefined) {
      this.question = undefined;
      this.reported = false;
      this.streamingIndex = -1;
      await session.prompt(next.text, next.images);
      this.streamingIndex = -1;
      this.throwIfStopped();
      if (this.question || (waitForReport && !this.reported && this.queued.length === 0)) {
        const previous = this.status;
        this.setStatus('needsInput');
        next = await new Promise<UserMessage>((resolve) => {
          this.replyResolver = resolve;
        });
        this.throwIfStopped();
        this.setStatus(previous);
      } else {
        next = this.queued.length > 0 && !(waitForReport && this.reported) ? this.takeQueued() : undefined;
      }
    }
  }

  onSessionEvent(e: SessionEvent): void {
    if (e.kind === 'message' || e.kind === 'thought') {
      const role = e.kind === 'message' ? 'agent' : 'thought';
      if (this.streamingIndex >= 0 && this.streamingRole === role && this.transcript[this.streamingIndex]) {
        this.transcript[this.streamingIndex].text += e.text;
        this.changed.add(this.streamingIndex);
        this.emit();
      } else {
        this.push(role, e.text);
        this.streamingIndex = this.transcript.length - 1;
        this.streamingRole = role;
      }
      return;
    }
    const known = this.toolIndex.get(e.id);
    const existing = known !== undefined ? this.transcript[known] : undefined;
    const { activity } = applyToolUpdate(existing?.tool, e, Date.now());
    this.toolConsole.update(activity);
    const line = `${activity.title}${activity.status ? ` [${activity.status}]` : ''}`;
    if (existing && known !== undefined) {
      existing.text = line;
      existing.tool = activity;
      this.changed.add(known);
      this.emit();
    } else {
      this.push('tool', line, activity);
      this.toolIndex.set(e.id, this.transcript.length - 1);
    }
    this.streamingIndex = -1;
  }

  /** Plain-text history of the conversation, used to restore context in a new engine session. */
  historyText(maxChars = 12_000): string {
    const lines = this.transcript.filter((m) => m.role === 'user' || m.role === 'agent').map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`);
    let out = '';
    for (let i = lines.length - 1; i >= 0 && out.length < maxChars; i--) {
      out = `${lines[i]}\n\n${out}`;
    }
    return out.slice(-maxChars);
  }
}

export type PermissionHandler = (run: Run, call: PermissionCall, readOnly: boolean) => Promise<boolean>;
