import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type { PermissionCall, PromptImage, SessionEvent, UsageReport } from './types.js';

export type AcpMcpServer = { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] };

export interface AcpSessionOptions {
  /** Label used in errors, for example "Claude Code". */
  label: string;
  command: string;
  /** Full argument list of the ACP agent process. */
  args: string[];
  cwd: string;
  mcpServers: AcpMcpServer[];
  env: NodeJS.ProcessEnv;
  /** Variables resolved when the process starts, such as short-lived tokens. */
  extraEnv?: () => Promise<Record<string, string>>;
  /** Model to select through the protocol when the agent offers a model option and none was passed on the command line. */
  model?: string;
  /** Reasoning effort level, selected through the protocol when the model offers one. */
  reasoningEffort?: string;
  /**
   * An API key was put in the environment: sign in with the agent's API key method (`authenticate`) before the session.
   * Codex and Gemini CLI refuse every session until the client does so, whatever the environment holds.
   */
  authWithApiKey?: boolean;
  /** Text put before the first prompt (agent instructions for agents without custom agent files). */
  preamble?: string;
  onEvent: (event: SessionEvent) => void;
  onPermission: (call: PermissionCall) => Promise<boolean>;
  onLog?: (line: string) => void;
  onUsage?: (usage: UsageReport) => void;
  /** Leave the agent's self-approving mode, so that its actions go through onPermission. */
  askPermission?: boolean;
}

/** JSON-RPC error code of ACP's "authentication required". */
const AUTH_REQUIRED = -32000;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : typeof (e as { message?: unknown })?.message === 'string' ? (e as { message: string }).message : String(e);
}

interface AcpIo {
  input: Writable;
  output: Readable;
  exited: Promise<never>;
}

/** The model option of a session: the models it offers by the values the agent accepts, and the one in use. */
function modelChoices(options: acp.SessionConfigOption[]): { models: AcpSession['availableModels']; current: string } | undefined {
  const option = options.find((o) => o.category === 'model' || o.id === 'model');
  if (option?.type !== 'select') {
    return undefined;
  }
  const values = (option.options as (acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup)[]).flatMap((o) => ('group' in o ? o.options : [o]));
  return values.length
    ? { models: values.map((o) => ({ modelId: o.value, name: o.name, description: o.description ?? undefined })), current: option.currentValue }
    : undefined;
}

/** The reasoning effort option of a session: its id, the levels the model offers and the one in use. */
function thoughtLevel(options: acp.SessionConfigOption[] | null | undefined): { id: string; levels: string[]; current: string } | undefined {
  const option = options?.find((o) => o.category === 'thought_level');
  if (option?.type !== 'select') {
    return undefined;
  }
  const levels = (option.options as (acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup)[])
    .flatMap((o) => ('group' in o ? o.options : [o]))
    .map((o) => o.value);
  return levels.length ? { id: option.id, levels, current: option.currentValue } : undefined;
}

/** A coding agent process (Copilot CLI, Claude Code, Codex, Gemini CLI, ...) driven over the Agent Client Protocol. */
export class AcpSession {
  private proc?: ChildProcess;
  private connection?: acp.ClientSideConnection;
  /** Id of the ACP session, once started. */
  sessionId?: string;
  private exitError?: string;
  /** Models the CLI offers, as reported when the session starts. */
  availableModels: { modelId: string; name: string; description?: string | null; _meta?: Record<string, unknown> | null }[] = [];
  currentModelId?: string;
  currentEffort?: string;
  private configOptions: acp.SessionConfigOption[] = [];
  private acceptsImages = false;
  private preamble?: string;

  constructor(private readonly options: AcpSessionOptions) {
    this.preamble = options.preamble;
  }

  get model(): string | undefined {
    return this.currentModelId;
  }

  get effort(): string | undefined {
    return this.currentEffort;
  }

  async start(): Promise<void> {
    const { input, output, exited } = this.spawnLocal(this.options.args, { ...this.options.env, ...(await this.options.extraEnv?.()) });
    exited.catch(() => undefined);
    const stream = acp.ndJsonStream(Writable.toWeb(input) as WritableStream<Uint8Array>, Readable.toWeb(output) as ReadableStream<Uint8Array>);
    this.connection = new acp.ClientSideConnection(() => this.createClient(), stream);
    const init = await Promise.race([this.connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }), exited]);
    this.acceptsImages = !!init.agentCapabilities?.promptCapabilities?.image;
    const keyMethod = init.authMethods?.find((m) => /api.?key/i.test(m.id));
    if (this.options.authWithApiKey && keyMethod) {
      await Promise.race([this.connection.authenticate({ methodId: keyMethod.id }), exited]).catch((e: unknown) => {
        throw new Error(`${this.options.label} refused the API key: ${errorText(e)}`);
      });
    }
    const session = await Promise.race([
      this.connection.newSession({ cwd: this.options.cwd, mcpServers: this.options.mcpServers as acp.McpServer[] }),
      exited,
    ]).catch((e: unknown) => {
      if ((e as { code?: number })?.code === AUTH_REQUIRED) {
        const methods = (init.authMethods ?? []).map((m) => m.name).join(', ');
        throw new Error(
          `${this.options.label} is not signed in (authentication required). Add its API key in Settings > Engines${methods ? `, or sign in with one of: ${methods}` : ''}.`,
        );
      }
      throw e;
    });
    this.sessionId = session.sessionId;
    const models = (session as { models?: { availableModels?: AcpSession['availableModels']; currentModelId?: string } | null }).models;
    this.availableModels = models?.availableModels ?? [];
    this.currentModelId = models?.currentModelId;
    this.configOptions = session.configOptions ?? [];
    // Agents that offer the model as a config option (current Claude Code and Codex adapters) list their models there,
    // by the values the option accepts; Codex's model state instead repeats each model once per reasoning effort.
    const choices = modelChoices(this.configOptions);
    if (choices) {
      this.availableModels = choices.models;
      this.currentModelId = choices.current;
    }
    await this.selectModel();
    if (this.options.askPermission) {
      await this.leaveAutoMode(session.modes);
    }
    if (this.options.reasoningEffort) {
      await this.configure({ effort: this.options.reasoningEffort }).catch((e: unknown) =>
        this.options.onLog?.(`Could not set the reasoning effort ${this.options.reasoningEffort}: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    this.currentEffort = thoughtLevel(this.configOptions)?.current;
  }

  /** Agents that offer a model as a session config option get the requested model through the protocol. */
  private async selectModel(): Promise<void> {
    const wanted = this.options.model;
    if (!wanted || !this.connection || !this.sessionId || wanted === this.currentModelId) {
      return;
    }
    if (!this.hasModelOption() && !this.availableModels.length) {
      return;
    }
    try {
      await this.setModel(wanted);
      this.currentModelId = wanted;
    } catch (e) {
      this.options.onLog?.(`Could not select model ${wanted}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Throws when the mode cannot be changed: the caller relies on the app's permission policy being asked. */
  private async leaveAutoMode(modes: acp.NewSessionResponse['modes']): Promise<void> {
    const option = this.configOptions.find((o) => o.category === 'mode' || o.id === 'mode');
    const current = option?.type === 'select' ? option.currentValue : modes?.currentModeId;
    if (!current || !['auto', 'acceptEdits', 'bypassPermissions', 'dontAsk'].includes(current)) {
      return;
    }
    if (option) {
      await this.setOption(option.id, 'default');
    } else {
      await this.connection!.setSessionMode({ sessionId: this.sessionId!, modeId: 'default' });
    }
  }

  private hasModelOption(): boolean {
    return this.configOptions.some((o) => o.category === 'model' || o.id === 'model');
  }

  /**
   * Picks the model of the session. Agents with a model config option use it; agents that only list their models
   * (Claude Code) switch with `session/set_model`. A model name is never passed through the environment: the ids such an
   * agent lists are its own aliases ("default", "opus"), which the API would refuse as model names.
   */
  private async setModel(model: string): Promise<void> {
    if (this.hasModelOption()) {
      await this.setOption(this.optionId('model'), model);
      return;
    }
    if (!this.connection || !this.sessionId) {
      throw new Error(this.exitError ?? 'ACP session not started');
    }
    await this.connection.request('session/set_model', { sessionId: this.sessionId, modelId: model });
  }

  /** Switches the session to a model and returns its reasoning effort levels and default, if it has any. */
  async effortsFor(model: string): Promise<{ levels: string[]; current: string } | undefined> {
    if (!this.hasModelOption()) {
      return undefined;
    }
    await this.setOption(this.optionId('model'), model);
    return thoughtLevel(this.configOptions);
  }

  /** Changes the model or reasoning effort for the next prompts, keeping the conversation. */
  async configure(change: { model?: string; effort?: string }): Promise<boolean> {
    if (change.model && change.model !== this.currentModelId) {
      await this.setModel(change.model);
      this.currentModelId = change.model;
    }
    const effort = thoughtLevel(this.configOptions);
    if (change.effort && effort?.levels.includes(change.effort) && change.effort !== effort.current) {
      await this.setOption(effort.id, change.effort);
    }
    this.currentEffort = thoughtLevel(this.configOptions)?.current;
    return true;
  }

  private optionId(category: string): string {
    return this.configOptions.find((o) => o.category === category)?.id ?? category;
  }

  private async setOption(configId: string, value: string): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error(this.exitError ?? 'ACP session not started');
    }
    const res = await this.connection.setSessionConfigOption({ sessionId: this.sessionId, configId, value });
    this.configOptions = res.configOptions ?? this.configOptions;
  }

  async prompt(text: string, images: PromptImage[] = []): Promise<string> {
    if (!this.connection || !this.sessionId) {
      throw new Error(this.exitError ?? 'ACP session not started');
    }
    if (this.preamble) {
      text = `${this.preamble}\n\n---\n\n${text}`;
      this.preamble = undefined;
    }
    const prompt: acp.ContentBlock[] = [];
    if (images.length && this.acceptsImages) {
      prompt.push({ type: 'text', text }, ...images.map((i) => ({ type: 'image' as const, mimeType: i.mimeType, data: i.data })));
    } else {
      // Agents without image input can still open the saved files.
      const files = images.map((i) => `- ${i.path}`).join('\n');
      prompt.push({ type: 'text', text: files ? `${text}\n\nImages attached by the user:\n${files}` : text });
    }
    const result = await this.connection.prompt({ sessionId: this.sessionId, prompt });
    const u = result.usage;
    if (u) {
      const n = (v: number | null | undefined): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const cached = (n(u.cachedReadTokens) ?? 0) + (n(u.cachedWriteTokens) ?? 0);
      // Agents differ: for some the input includes what came from the cache. Their own total tells which.
      const includesCache = cached > 0 && u.inputTokens >= cached && u.totalTokens === u.inputTokens + u.outputTokens;
      this.options.onUsage?.({
        inputTokens: includesCache ? u.inputTokens - cached : n(u.inputTokens),
        outputTokens: n(u.outputTokens),
        reasoningTokens: n(u.thoughtTokens),
        cacheReadTokens: n(u.cachedReadTokens),
        cacheWriteTokens: n(u.cachedWriteTokens),
        model: this.currentModelId,
      });
    }
    return result.stopReason;
  }

  async cancel(): Promise<void> {
    if (this.connection && this.sessionId) {
      await this.connection.cancel({ sessionId: this.sessionId }).catch(() => undefined);
    }
  }

  dispose(): void {
    const proc = this.proc;
    this.proc = undefined;
    if (!proc?.pid) {
      return;
    }
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    } else {
      proc.kill('SIGTERM');
    }
  }

  private spawnLocal(args: string[], env: NodeJS.ProcessEnv): AcpIo {
    const isWin = process.platform === 'win32';
    const proc = spawn(isWin ? `"${this.options.command}"` : this.options.command, args, {
      cwd: this.options.cwd,
      shell: isWin,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    const stderr: string[] = [];
    proc.stderr?.on('data', (d: Buffer) => {
      const line = d.toString().trimEnd();
      stderr.push(line);
      this.options.onLog?.(line);
    });
    const exited = new Promise<never>((_, reject) => {
      proc.on('error', (e) => reject(new Error(`Could not start ${this.options.label} (${this.options.command}): ${e.message}`)));
      proc.on('exit', (code) => {
        this.exitError = `${this.options.label} exited with code ${code}. ${stderr.slice(-5).join(' ').trim()}`;
        reject(new Error(this.exitError));
      });
    });
    if (!proc.stdin || !proc.stdout) {
      throw new Error(`Failed to start the ${this.options.label} ACP process`);
    }
    return { input: proc.stdin, output: proc.stdout, exited };
  }

  private createClient(): acp.Client {
    return {
      requestPermission: async (params) => {
        const tc = params.toolCall;
        const allowed = await this.options.onPermission({
          kind: tc.kind ?? undefined,
          title: tc.title ?? undefined,
          rawInput: tc.rawInput,
          paths: (tc.locations ?? []).map((l) => l.path),
        });
        const pick = (kinds: string[]): string | undefined => params.options.find((o) => kinds.includes(o.kind))?.optionId;
        const optionId = allowed ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
        return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
      },
      sessionUpdate: async (params) => {
        const u = params.update;
        switch (u.sessionUpdate) {
          case 'agent_message_chunk':
            if (u.content.type === 'text') {
              this.options.onEvent({ kind: 'message', text: u.content.text });
            }
            break;
          case 'agent_thought_chunk':
            if (u.content.type === 'text') {
              this.options.onEvent({ kind: 'thought', text: u.content.text });
            }
            break;
          case 'tool_call':
          case 'tool_call_update':
            this.options.onEvent({
              kind: 'tool',
              id: u.toolCallId,
              title: u.title ?? undefined,
              status: u.status ?? undefined,
              toolKind: u.kind ?? undefined,
              rawInput: u.rawInput,
              rawOutput: u.rawOutput,
              content: u.content ?? undefined,
            });
            break;
          case 'usage_update':
            // The cost is cumulative for the session; the context numbers show how full the window is.
            this.options.onUsage?.({
              contextUsed: u.used,
              contextSize: u.size,
              cost: u.cost ? { amount: u.cost.amount, currency: u.cost.currency } : undefined,
            });
            break;
          default:
            break;
        }
      },
    };
  }
}
