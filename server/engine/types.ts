import type { AppToolHost } from '../app-api/tools.js';

export type SessionEvent =
  | { kind: 'message'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; title?: string; status?: string; toolKind?: string; rawInput?: unknown; rawOutput?: unknown; content?: unknown };

export interface PermissionCall {
  kind?: string;
  title?: string;
  rawInput?: unknown;
  paths: string[];
}

/** Structured channel from the agent back to the app (ask_human, report_status, ...). */
export interface BridgeHandlers {
  askHuman(question: string): void;
  submitReview(review: ReviewResult): void;
  reportStatus(status: { summary: string; pullRequestUrl?: string; outcome?: TestOutcome; pageUrl?: string; findings?: TestFinding[] }): void;
  reportProgress(progress: { summary: string; done?: number; total?: number }): void;
  submitReport?(report: unknown): void;
  /** Chats only: the app's own features as tools (app_features, app_call, app_open_page...). */
  app?: AppToolHost;
}

export type TestOutcome = 'passed' | 'failed' | 'partial' | 'blocked';

/** A failed test case reported by a tester. */
export interface TestFinding {
  id: string;
  title: string;
  severity: 'blocker' | 'major' | 'minor';
  expected?: string;
  actual?: string;
  evidence?: string;
}

export interface ReviewFinding {
  severity: 'blocker' | 'major' | 'minor' | 'nit';
  file?: string;
  line?: number;
  message: string;
  suggestion?: string;
}

export interface ReviewResult {
  verdict: 'approve' | 'request_changes';
  summary: string;
  findings: ReviewFinding[];
}

/** Token consumption and cost an engine reports for one prompt turn (a delta, not a running total), or a cumulative cost. */
export interface UsageReport {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Cumulative cost of the engine session so far, as the engine itself reports it (ACP agents). */
  cost?: { amount: number; currency: string };
  /** Cost of this one call, as the endpoint reports it (OpenRouter). */
  costDelta?: { amount: number; currency: string };
  /** The model that answered, when the engine says. */
  model?: string;
  /** Tokens in the context window after the turn, and its size. */
  contextUsed?: number;
  contextSize?: number;
}

export interface EngineSessionOptions {
  runId: string;
  cwd: string;
  /** Custom agent (from ~/.copilot/agents) to start the session with. */
  agent?: string;
  model?: string;
  /** Reasoning effort level, for models that have one. */
  effort?: string;
  /** Gateway servers the session may use. */
  servers: string[];
  /** Name under which a server is shown to the agent (server -> alias). */
  aliases?: Record<string, string>;
  /** Bearer token for the gateway and the bridge. */
  token: string;
  /** Instructions sent before the first prompt (engines without agent files use it as system prompt). */
  instructions?: string;
  bridge: BridgeHandlers;
  onEvent(event: SessionEvent): void;
  /** Resolves true to allow. */
  onPermission(call: PermissionCall): Promise<boolean>;
  onLog(line: string): void;
  /** Called after each prompt turn with what it consumed, for the engines that report it. */
  onUsage?(usage: UsageReport): void;
  /** Process environment changes for this session; undefined removes a variable. */
  env?: Record<string, string | undefined>;
  /** Make the agent ask the app before it acts, when it would otherwise decide by itself (Claude Code starts in its "auto" mode). */
  askPermission?: boolean;
}

/** An image pasted by the user, with the file it was saved to. */
export interface PromptImage {
  mimeType: string;
  data: string;
  path: string;
}

export interface EngineSession {
  /** Model and reasoning effort in use once started, when the engine reports them. */
  readonly model?: string;
  readonly effort?: string;
  /** Id of the session in the engine itself, when it has one (used to find the engine's own usage records). */
  readonly sessionId?: string;
  start(): Promise<void>;
  /** Changes the model or reasoning effort without a new session, when the engine can. */
  configure?(change: { model?: string; effort?: string }): Promise<boolean>;
  prompt(text: string, images?: PromptImage[]): Promise<string>;
  cancel(): Promise<void>;
  dispose(): void;
}

/** An ACP agent id (copilot, claude, codex, gemini, custom) or `api:<connection id>`. */
export type EngineId = string;

export interface Engine {
  id: EngineId;
  label: string;
  createSession(options: EngineSessionOptions): EngineSession;
}
