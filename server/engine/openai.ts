import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type AppToolName, appToolSchemas, runAppTool } from '../app-api/tools.js';
import { upstream } from '../mcp/upstream.js';
import { type ApiConnection, type ApiPreset, secrets } from '../settings.js';
import { errorMessage } from '../util.js';
import { BRIDGE_TOOLS } from './bridge.js';
import type { Engine, EngineSession, EngineSessionOptions, PromptImage, UsageReport } from './types.js';

type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

interface ToolDef {
  type: 'function';
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

const MAX_TOOLS = 128;
const MAX_STEPS = 30;

const BRIDGE_SCHEMAS: Record<string, Record<string, unknown>> = {
  ask_human: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
  report_status: {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      pullRequestUrl: { type: 'string' },
      pageUrl: { type: 'string' },
      outcome: { type: 'string', enum: ['passed', 'failed', 'partial', 'blocked'] },
    },
    required: ['summary'],
  },
  report_progress: {
    type: 'object',
    properties: { summary: { type: 'string' }, done: { type: 'integer' }, total: { type: 'integer' } },
    required: ['summary'],
  },
};

/** The `usage` object of a chat completion (OpenAI, Azure, Ollama, LM Studio, OpenRouter...); fields differ a little between them. */
export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
}

export function parseChatUsage(u: ChatUsage): UsageReport {
  const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const input = n(u.prompt_tokens) ?? n(u.input_tokens);
  const cached = n(u.prompt_tokens_details?.cached_tokens);
  return {
    // prompt_tokens includes the cached ones; they are counted apart.
    inputTokens: input !== undefined ? Math.max(0, input - (cached ?? 0)) : undefined,
    outputTokens: n(u.completion_tokens) ?? n(u.output_tokens),
    cacheReadTokens: n(u.prompt_tokens_details?.cached_tokens),
    cacheWriteTokens: n(u.prompt_tokens_details?.cache_write_tokens),
    reasoningTokens: n(u.completion_tokens_details?.reasoning_tokens),
    // OpenRouter reports what the call cost in US dollars.
    costDelta: n(u.cost) !== undefined ? { amount: u.cost as number, currency: 'USD' } : undefined,
  };
}

function toolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * OpenAI-compatible chat completions with MCP tools (Azure AI Foundry, GitHub Models, OpenAI, ...).
 * Tools are called in-process through the upstream manager, so policy and audit still apply.
 */
class OpenAiSession implements EngineSession {
  private readonly messages: ChatMessage[] = [];
  private abort?: AbortController;
  private readonly toolMap = new Map<string, { server: string; tool: string } | { bridge: string } | { app: AppToolName }>();
  private tools: ToolDef[] = [];
  private lastUsage?: UsageReport;
  private usageSupported = true;

  constructor(
    private readonly o: EngineSessionOptions,
    private readonly conn: ApiConnection,
  ) {}

  async start(): Promise<void> {
    this.messages.push({
      role: 'system',
      content: [
        'You are Orrery, an engineering assistant with tools (MCP servers) for databases, logs, wikis, source control and work items.',
        'Prefer calling tools to guessing. Be concise. When you return tabular data or a report, include it as a ```csv fenced block.',
        this.o.instructions ?? '',
      ].join('\n'),
    });
    for (const name of ['ask_human', 'report_status', 'report_progress']) {
      this.toolMap.set(name, { bridge: name });
      this.tools.push({ type: 'function', function: { name, description: BRIDGE_TOOLS[name as keyof typeof BRIDGE_TOOLS], parameters: BRIDGE_SCHEMAS[name] } });
    }
    if (this.o.bridge.app) {
      for (const t of appToolSchemas()) {
        this.toolMap.set(t.name, { app: t.name });
        this.tools.push({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });
      }
    }
    for (const server of this.o.servers) {
      if (upstream.status(server)?.state !== 'connected') {
        await upstream.connect(server).catch(() => undefined);
      }
      for (const t of upstream.visibleTools(server)) {
        if (this.tools.length >= MAX_TOOLS) {
          this.o.onLog(`Tool limit reached (${MAX_TOOLS}); some tools of ${server} are not available.`);
          break;
        }
        const name = toolName(server, t.name);
        this.toolMap.set(name, { server, tool: t.name });
        this.tools.push({
          type: 'function',
          function: { name, description: `[${server}] ${t.description ?? ''}`.slice(0, 1024), parameters: { type: 'object', ...t.inputSchema } },
        });
      }
    }
  }

  async prompt(text: string, images: PromptImage[] = []): Promise<string> {
    const cfg = this.conn;
    const apiKey = secrets.get(apiKeySecret(cfg.id));
    if (!cfg.endpoint || !cfg.model) {
      throw new Error('The OpenAI-compatible engine is not configured (Settings > Engine).');
    }
    this.messages.push({
      role: 'user',
      content: images.length
        ? [{ type: 'text', text }, ...images.map((i): ContentPart => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.data}` } }))]
        : text,
    });
    this.abort = new AbortController();
    for (let step = 0; step < MAX_STEPS; step++) {
      const reply = await this.complete(cfg.endpoint, this.o.model || cfg.model, cfg.authHeader, apiKey);
      this.messages.push(reply);
      if (this.lastUsage) {
        this.o.onUsage?.({ ...this.lastUsage, model: this.o.model || cfg.model });
        this.lastUsage = undefined;
      }
      if (!reply.tool_calls?.length) {
        return 'end_turn';
      }
      let stop = false;
      for (const call of reply.tool_calls) {
        const result = await this.runTool(call.id, call.function.name, call.function.arguments);
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: result.text });
        stop ||= result.stop;
      }
      if (stop) {
        return 'end_turn';
      }
    }
    return 'max_turn_requests';
  }

  private async runTool(id: string, name: string, rawArgs: string): Promise<{ text: string; stop: boolean }> {
    let args: Record<string, unknown> = {};
    try {
      args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch {
      return { text: 'Invalid JSON arguments.', stop: false };
    }
    const target = this.toolMap.get(name);
    this.o.onEvent({ kind: 'tool', id, title: name, status: 'in_progress', toolKind: 'other', rawInput: args });
    if (!target) {
      this.o.onEvent({ kind: 'tool', id, status: 'failed', rawOutput: 'unknown tool' });
      return { text: `Unknown tool ${name}`, stop: false };
    }
    if ('bridge' in target) {
      const b = this.o.bridge;
      if (target.bridge === 'ask_human') {
        b.askHuman(String(args.question ?? ''));
      } else if (target.bridge === 'report_status') {
        b.reportStatus(args as never);
      } else {
        b.reportProgress(args as never);
      }
      this.o.onEvent({ kind: 'tool', id, status: 'completed', rawOutput: 'ok' });
      return { text: target.bridge === 'ask_human' ? 'Question delivered; wait for the answer.' : 'Recorded.', stop: target.bridge === 'ask_human' };
    }
    if ('app' in target) {
      const result = await runAppTool(target.app, args, this.o.runId, this.o.bridge.app!);
      this.o.onEvent({
        kind: 'tool',
        id,
        status: result.isError ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text: result.text } }],
      });
      return { text: result.text, stop: false };
    }
    const allowed = await this.o.onPermission({ kind: 'other', title: name, rawInput: args, paths: [] });
    if (!allowed) {
      this.o.onEvent({ kind: 'tool', id, status: 'failed', rawOutput: 'denied' });
      return { text: 'The user denied this tool call.', stop: false };
    }
    let result: CallToolResult;
    try {
      result = await upstream.callTool(target.server, target.tool, args, `run:${this.o.runId}`);
    } catch (e) {
      result = { content: [{ type: 'text', text: errorMessage(e) }], isError: true };
    }
    const text = (result.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
    this.o.onEvent({ kind: 'tool', id, status: result.isError ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text } }] });
    return { text: text || '(empty result)', stop: false };
  }

  private async complete(endpoint: string, model: string, authHeader: ApiConnection['authHeader'], apiKey?: string): Promise<ChatMessage> {
    const request = (withUsage: boolean): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders(endpoint, authHeader, apiKey) },
        signal: this.abort?.signal,
        body: JSON.stringify({
          model,
          messages: this.messages,
          tools: this.tools.length ? this.tools : undefined,
          stream: true,
          stream_options: withUsage ? { include_usage: true } : undefined,
        }),
      });
    // `stream_options` is how OpenAI-compatible endpoints report token usage; the few that reject it are asked again without.
    let res = await request(this.usageSupported);
    if (res.status === 400 && this.usageSupported) {
      const text = await res.text();
      if (!/stream_options|include_usage/i.test(text)) {
        throw new Error(`Model endpoint returned ${res.status}: ${text.slice(0, 500)}`);
      }
      this.usageSupported = false;
      res = await request(false);
    }
    if (!res.ok || !res.body) {
      throw new Error(`Model endpoint returned ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }
    let content = '';
    const calls: { id: string; name: string; args: string }[] = [];
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) {
          continue;
        }
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          continue;
        }
        const json = JSON.parse(data) as {
          choices?: { delta?: { content?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
          usage?: ChatUsage | null;
        };
        if (json.usage) {
          this.lastUsage = parseChatUsage(json.usage);
        }
        const delta = json.choices?.[0]?.delta;
        if (delta?.content) {
          content += delta.content;
          this.o.onEvent({ kind: 'message', text: delta.content });
        }
        for (const tc of delta?.tool_calls ?? []) {
          const slot = (calls[tc.index] ??= { id: '', name: '', args: '' });
          slot.id ||= tc.id ?? '';
          slot.name += tc.function?.name ?? '';
          slot.args += tc.function?.arguments ?? '';
        }
      }
    }
    const toolCalls = calls
      .filter(Boolean)
      .map((c, i) => ({ id: c.id || `call_${i}`, type: 'function' as const, function: { name: c.name, arguments: c.args } }));
    return { role: 'assistant', content: content || null, tool_calls: toolCalls.length ? toolCalls : undefined };
  }

  async cancel(): Promise<void> {
    this.abort?.abort();
  }

  dispose(): void {
    this.abort?.abort();
  }
}

/** Secret holding the API key of a connection. */
export const apiKeySecret = (id: string): string => `engine.api.${id}.apiKey`;

/** Chat completions URL and auth of the well-known OpenAI-compatible endpoints. */
export const API_PRESETS: Record<ApiPreset, { label: string; endpoint: string; authHeader: ApiConnection['authHeader']; model: string; help: string }> = {
  openai: {
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    authHeader: 'bearer',
    model: 'gpt-4.1',
    help: 'API key from platform.openai.com.',
  },
  'azure-foundry': {
    label: 'Azure AI Foundry / Azure OpenAI',
    endpoint: 'https://<resource>.openai.azure.com/openai/v1/chat/completions',
    authHeader: 'api-key',
    model: 'gpt-4.1',
    help: 'Model deployment name as model; key from the Foundry project or the Azure OpenAI resource.',
  },
  anthropic: {
    label: 'Anthropic (Claude API)',
    endpoint: 'https://api.anthropic.com/v1/chat/completions',
    authHeader: 'bearer',
    model: 'claude-sonnet-4-5',
    help: 'API key from console.anthropic.com.',
  },
  ollama: {
    label: 'Ollama (local)',
    endpoint: 'http://host.docker.internal:11434/v1/chat/completions',
    authHeader: 'none',
    model: 'qwen3:14b',
    help: 'Use http://localhost:11434 outside Docker. Pick a model that supports tools.',
  },
  'github-models': {
    label: 'GitHub Models',
    endpoint: 'https://models.github.ai/inference/chat/completions',
    authHeader: 'bearer',
    model: 'openai/gpt-4.1',
    help: 'A GitHub token with the models scope.',
  },
  openrouter: {
    label: 'OpenRouter',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    authHeader: 'bearer',
    model: 'anthropic/claude-sonnet-4.5',
    help: 'API key from openrouter.ai.',
  },
  lmstudio: {
    label: 'LM Studio (local)',
    endpoint: 'http://host.docker.internal:1234/v1/chat/completions',
    authHeader: 'none',
    model: '',
    help: 'Start the LM Studio server first.',
  },
  custom: {
    label: 'Other OpenAI-compatible endpoint',
    endpoint: '',
    authHeader: 'bearer',
    model: '',
    help: 'Any /chat/completions endpoint with tool calling.',
  },
};

/** Authentication headers of a connection. Anthropic's own API also wants its key and version in dedicated headers. */
export function apiHeaders(endpoint: string, authHeader: ApiConnection['authHeader'], key?: string): Record<string, string> {
  if (!key || authHeader === 'none') {
    return {};
  }
  const headers: Record<string, string> = authHeader === 'api-key' ? { 'api-key': key } : { Authorization: `Bearer ${key}` };
  if (/^https:\/\/api\.anthropic\.com\//i.test(endpoint)) {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  }
  return headers;
}

/** Models the endpoint lists at /models (OpenAI, Ollama, LM Studio, OpenRouter...); empty when it has no such list. */
export async function listApiModels(conn: ApiConnection): Promise<string[]> {
  let url = conn.endpoint.replace(/\/chat\/completions\/?(\?.*)?$/, '/models$1');
  if (url === conn.endpoint) {
    return [];
  }
  if (/^https:\/\/api\.anthropic\.com\//i.test(url) && !url.includes('?')) {
    // Anthropic lists 20 models unless asked for more.
    url += '?limit=1000';
  }
  const res = await fetch(url, {
    headers: apiHeaders(conn.endpoint, conn.authHeader, secrets.get(apiKeySecret(conn.id))),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`${conn.name}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
  const body = (await res.json()) as { data?: { id?: string }[]; models?: { name?: string }[] };

  return [...(body.data ?? []).map((m) => m.id ?? ''), ...(body.models ?? []).map((m) => m.name ?? '')].filter(Boolean).sort();
}

/**
 * Proves the endpoint, key and model work with a tiny chat completion. Used for endpoints that have no model list,
 * where listing cannot tell a wrong key from a right one.
 */
export async function probeApiConnection(conn: ApiConnection): Promise<void> {
  if (!conn.model) {
    throw new Error(`${conn.name}: the endpoint lists no models. Type the model name to test it.`);
  }
  const res = await fetch(conn.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiHeaders(conn.endpoint, conn.authHeader, secrets.get(apiKeySecret(conn.id))) },
    signal: AbortSignal.timeout(20_000),
    // No token cap: the parameter is named differently across endpoints and models, and the answer is one word.
    body: JSON.stringify({ model: conn.model, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
  });
  if (!res.ok) {
    throw new Error(`${conn.name}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}

export function apiEngine(conn: ApiConnection): Engine {
  return {
    id: `api:${conn.id}`,
    label: conn.name,
    createSession: (o) => new OpenAiSession(o, conn),
  };
}
