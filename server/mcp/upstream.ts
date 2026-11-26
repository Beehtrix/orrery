import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { config } from '../config.js';
import { run } from '../db.js';
import { bus } from '../events.js';
import { githubToken, windowsIdentity } from '../signin/signin.js';
import { clip, errorMessage, mask } from '../util.js';
import { expand, remoteHeaders, stdioLaunch } from './launch.js';
import { StoredOAuthProvider, pendingStates } from './oauth.js';
import { checkCall, toolVisible } from './policy.js';
import { mcpStore } from './store.js';
import type { McpServerConfig, McpState, McpStatus, McpToolInfo } from './types.js';

interface Entry {
  cfg: McpServerConfig;
  state: McpState;
  error?: string;
  client?: Client;
  transport?: Transport;
  tools: McpToolInfo[];
  stderr: string[];
  connecting?: Promise<void>;
  connectedAt?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  retries: number;
  oauth?: StoredOAuthProvider;
  /** Transport waiting for the OAuth redirect (finishAuth). */
  authTransport?: StreamableHTTPClientTransport | SSEClientTransport;
}

const CONNECT_TIMEOUT_MS = 180_000;
const MAX_RESULT_CHARS = 200_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]);
}

/** The sign-in a server needs and the app does not have, as a message; undefined when nothing is missing. */
export function signInProblem(cfg: McpServerConfig): string | undefined {
  if (cfg.useGithubAuth && !githubToken() && !Object.keys(cfg.headers).some((h) => h.toLowerCase() === 'authorization')) {
    return 'Sign in with GitHub in Settings > Accounts';
  }
  if (cfg.catalogId === 'mssql' && ['windows', 'ntlm', 'kerberos'].includes((cfg.env.MSSQL_AUTH ?? 'windows').toLowerCase()) && !windowsIdentity()?.password) {
    return 'Sign in with your Windows account in Settings > Accounts';
  }
  return undefined;
}

/** Owns one MCP client connection per configured server and enforces the server policy on every call. */
export class UpstreamManager {
  private readonly entries = new Map<string, Entry>();

  /** Connects to a server that is not saved, lists its tools and disconnects; throws when it cannot connect. */
  async probe(cfg: McpServerConfig, timeoutMs: number): Promise<{ tools: number }> {
    const e: Entry = { cfg: { ...cfg, timeoutSec: Math.ceil(timeoutMs / 1000) }, state: 'connecting', tools: [], stderr: [], retries: 0 };
    const { client } = await this.open(e).catch((err: unknown) => {
      const tail = e.stderr.slice(-4).join('\n');
      throw new Error(clip(mask(tail ? `${errorMessage(err)}\n${tail}` : errorMessage(err)), 1000));
    });
    try {
      return { tools: (await withTimeout(this.listAllTools(client), timeoutMs, 'Listing the tools')).length };
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  init(): void {
    for (const cfg of mcpStore.list()) {
      this.entries.set(cfg.name, { cfg, state: cfg.enabled ? 'connecting' : 'disabled', tools: [], stderr: [], retries: 0 });
    }
    for (const entry of this.entries.values()) {
      if (entry.cfg.enabled) {
        void this.connect(entry.cfg.name);
      }
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  config(name: string): McpServerConfig | undefined {
    return this.entries.get(name)?.cfg;
  }

  status(name: string): McpStatus | undefined {
    const e = this.entries.get(name);
    if (!e) {
      return undefined;
    }
    const visible = e.tools.filter((t) => toolVisible(e.cfg, t)).length;
    return {
      name,
      title: e.cfg.title,
      transport: e.cfg.transport,
      envTag: e.cfg.envTag,
      readOnly: e.cfg.readOnly,
      enabled: e.cfg.enabled,
      state: e.state,
      error: e.error,
      toolCount: visible,
      hiddenToolCount: e.tools.length - visible,
      connectedAt: e.connectedAt,
      catalogId: e.cfg.catalogId,
    };
  }

  statusList(): McpStatus[] {
    return this.names()
      .sort()
      .map((n) => this.status(n)!)
      .filter(Boolean);
  }

  tools(name: string): (McpToolInfo & { visible: boolean })[] {
    const e = this.entries.get(name);
    return e ? e.tools.map((t) => ({ ...t, visible: toolVisible(e.cfg, t) })) : [];
  }

  visibleTools(name: string): McpToolInfo[] {
    const e = this.entries.get(name);
    return e ? e.tools.filter((t) => toolVisible(e.cfg, t)) : [];
  }

  logs(name: string): string[] {
    return this.entries.get(name)?.stderr ?? [];
  }

  /** Saves a new or changed server and reconnects it. */
  async upsert(cfg: McpServerConfig): Promise<void> {
    mcpStore.save(cfg);
    const existing = this.entries.get(cfg.name);
    await this.disconnect(cfg.name);
    this.entries.set(cfg.name, { cfg, state: cfg.enabled ? 'connecting' : 'disabled', tools: [], stderr: [], retries: 0, oauth: existing?.oauth });
    this.emit(cfg.name);
    if (cfg.enabled) {
      void this.connect(cfg.name);
    }
  }

  async remove(name: string): Promise<void> {
    await this.disconnect(name);
    this.entries.delete(name);
    mcpStore.delete(name);
    bus.publish('mcp', { name, removed: true });
  }

  async disconnect(name: string): Promise<void> {
    const e = this.entries.get(name);
    if (!e) {
      return;
    }
    clearTimeout(e.retryTimer);
    const client = e.client;
    e.client = undefined;
    e.transport = undefined;
    if (client) {
      client.onclose = undefined;
      await client.close().catch(() => undefined);
    }
  }

  /** Connects (or reconnects) a server; concurrent callers share the same attempt. */
  connect(name: string): Promise<void> {
    const e = this.entries.get(name);
    if (!e) {
      return Promise.reject(new Error(`Unknown MCP server ${name}`));
    }
    if (e.connecting) {
      return e.connecting;
    }
    e.connecting = this.doConnect(e).finally(() => {
      e.connecting = undefined;
    });
    return e.connecting;
  }

  private async doConnect(e: Entry): Promise<void> {
    await this.disconnect(e.cfg.name);
    const missing = signInProblem(e.cfg);
    if (missing) {
      e.state = 'needs-auth';
      e.error = missing;
      this.emit(e.cfg.name);
      return;
    }
    e.state = 'connecting';
    e.error = undefined;
    this.emit(e.cfg.name);
    try {
      const { client, transport } = await this.open(e);
      e.client = client;
      e.transport = transport;
      e.tools = await this.listAllTools(client);
      e.state = 'connected';
      e.connectedAt = Date.now();
      e.retries = 0;
      client.onclose = () => {
        if (e.client !== client) {
          return;
        }
        e.client = undefined;
        e.state = 'failed';
        e.error = 'Connection closed';
        this.emit(e.cfg.name);
        this.scheduleRetry(e);
      };
    } catch (err) {
      const message = errorMessage(err);
      if (err instanceof UnauthorizedError || /\b401\b|unauthori[sz]ed|invalid_token|authorization header/i.test(message)) {
        e.state = 'needs-auth';
        e.error = e.cfg.oauth ? 'Sign in required' : `Unauthorized: ${message}`;
      } else {
        e.state = 'failed';
        const tail = e.stderr.slice(-8).join('\n');
        e.error = clip(mask(tail ? `${message}\n${tail}` : message), 2000);
        this.scheduleRetry(e);
      }
    }
    this.emit(e.cfg.name);
  }

  private scheduleRetry(e: Entry): void {
    if (!e.cfg.enabled || e.retries >= 5) {
      return;
    }
    const delay = Math.min(300_000, 15_000 * 2 ** e.retries);
    e.retries++;
    clearTimeout(e.retryTimer);
    e.retryTimer = setTimeout(() => void this.connect(e.cfg.name), delay);
    e.retryTimer.unref();
  }

  private async open(e: Entry): Promise<{ client: Client; transport: Transport }> {
    const cfg = e.cfg;
    const timeout = (cfg.timeoutSec ?? 0) * 1000 || CONNECT_TIMEOUT_MS;
    if (cfg.transport === 'stdio') {
      if (!cfg.command) {
        throw new Error('No command configured');
      }
      const launch = stdioLaunch(cfg);
      const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env: launch.env, cwd: launch.cwd, stderr: 'pipe' });
      e.stderr = [];
      transport.stderr?.on('data', (d: Buffer) => {
        e.stderr.push(...mask(d.toString()).split(/\r?\n/).filter(Boolean));
        e.stderr = e.stderr.slice(-200);
      });
      const client = this.newClient();
      await withTimeout(client.connect(transport), timeout, 'Starting the server');
      return { client, transport };
    }
    if (!cfg.url) {
      throw new Error('No URL configured');
    }
    const url = new URL(expand(cfg.url));
    const headers = remoteHeaders(cfg);
    if (cfg.oauth) {
      e.oauth ??= new StoredOAuthProvider(cfg.name);
    }
    const authProvider = cfg.oauth ? e.oauth : undefined;
    const attempt = async (transport: StreamableHTTPClientTransport | SSEClientTransport): Promise<{ client: Client; transport: Transport }> => {
      const client = this.newClient();
      try {
        await withTimeout(client.connect(transport), timeout, 'Connecting');
        return { client, transport };
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          e.authTransport = transport;
        }
        await client.close().catch(() => undefined);
        throw err;
      }
    };
    if (cfg.transport === 'sse') {
      return attempt(new SSEClientTransport(url, { requestInit: { headers }, authProvider }));
    }
    try {
      return await attempt(new StreamableHTTPClientTransport(url, { requestInit: { headers }, authProvider }));
    } catch (err) {
      if (err instanceof UnauthorizedError || /\b40[13]\b/.test(errorMessage(err))) {
        throw err;
      }
      // Older servers only speak the SSE transport.
      try {
        return await attempt(new SSEClientTransport(url, { requestInit: { headers }, authProvider }));
      } catch {
        throw err;
      }
    }
  }

  private newClient(): Client {
    return new Client({ name: 'orrery', version: config.version }, { capabilities: {} });
  }

  private async listAllTools(client: Client): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...(page.tools as McpToolInfo[]));
      cursor = page.nextCursor;
    } while (cursor && tools.length < 2000);
    return tools;
  }

  /** Starts the browser sign-in of a remote server; returns the URL to open. */
  async startOAuth(name: string): Promise<string> {
    const e = this.entries.get(name);
    if (!e || e.cfg.transport === 'stdio') {
      throw new Error('OAuth sign-in only applies to remote servers');
    }
    if (!e.cfg.oauth) {
      e.cfg = { ...e.cfg, oauth: true };
      mcpStore.save(e.cfg);
    }
    e.oauth = new StoredOAuthProvider(name);
    e.oauth.invalidateCredentials('tokens');
    await this.connect(name);
    const url = e.oauth.authorizationUrl;
    if (!url) {
      if (e.state === 'connected') {
        return '';
      }
      throw new Error(e.error ?? 'The server did not start an OAuth sign-in');
    }
    return url;
  }

  /** Completes a browser sign-in from the /oauth/callback redirect. */
  async finishOAuth(state: string, code: string): Promise<string> {
    const name = pendingStates.get(state);
    if (!name) {
      throw new Error('Unknown or expired sign-in request');
    }
    pendingStates.delete(state);
    const e = this.entries.get(name);
    if (!e?.authTransport) {
      throw new Error('No sign-in in progress for this server');
    }
    await e.authTransport.finishAuth(code);
    e.authTransport = undefined;
    await this.connect(name);
    return name;
  }

  async client(name: string): Promise<Client> {
    const e = this.entries.get(name);
    if (!e) {
      throw new Error(`Unknown MCP server "${name}"`);
    }
    if (!e.cfg.enabled) {
      throw new Error(`MCP server "${name}" is disabled`);
    }
    if (!e.client) {
      await this.connect(name);
    }
    if (!e.client) {
      throw new Error(`MCP server "${name}" is not connected: ${e.error ?? e.state}`);
    }
    return e.client;
  }

  /** Calls a tool with the server policy applied and records it in the audit log. */
  async callTool(name: string, tool: string, args: Record<string, unknown> | undefined, source: string): Promise<CallToolResult> {
    const started = Date.now();
    const audit = (ok: boolean, error?: string): void => {
      run(
        'INSERT INTO tool_calls(ts, server, tool, source, args, ok, duration_ms, error) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        started,
        name,
        tool,
        source,
        clip(mask(JSON.stringify(args ?? {})), 4000),
        ok ? 1 : 0,
        Date.now() - started,
        error ? clip(mask(error), 2000) : null,
      );
    };
    const fail = (message: string): CallToolResult => {
      audit(false, message);
      return { content: [{ type: 'text', text: message }], isError: true };
    };
    let client: Client;
    try {
      client = await this.client(name);
    } catch (err) {
      return fail(errorMessage(err));
    }
    const e = this.entries.get(name)!;
    const info = e.tools.find((t) => t.name === tool);
    if (!info) {
      return fail(`Tool "${tool}" does not exist on server "${name}".`);
    }
    const blocked = checkCall(e.cfg, info, args);
    if (blocked) {
      return fail(blocked);
    }
    try {
      const timeout = Math.max(30, e.cfg.timeoutSec ?? 300) * 1000;
      const result = (await client.callTool({ name: tool, arguments: args ?? {} }, undefined, { timeout })) as CallToolResult;
      const text = JSON.stringify(result.content ?? []);
      if (text.length > MAX_RESULT_CHARS) {
        result.content = [{ type: 'text', text: `${clip(text, MAX_RESULT_CHARS)}\n[truncated: result was ${text.length} characters]` }];
      }
      audit(!result.isError, result.isError ? clip(text, 500) : undefined);
      return result;
    } catch (err) {
      return fail(errorMessage(err));
    }
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(this.names().map((n) => this.disconnect(n)));
  }

  /** Restarts servers whose process or headers carry a sign-in, so a new or changed sign-in takes effect. */
  restartSignedIn(kind: 'windows' | 'github' | 'all'): void {
    for (const e of this.entries.values()) {
      if (!e.cfg.enabled) {
        continue;
      }
      const usesWindows = e.cfg.catalogId === 'mssql' || Object.values(e.cfg.env).some((v) => v.includes('${signin:windows'));
      const usesGithub = !!e.cfg.useGithubAuth || Object.values({ ...e.cfg.env, ...e.cfg.headers }).some((v) => v.includes('${signin:github'));
      const stale = e.state !== 'connected' && e.state !== 'connecting';
      if (stale || (kind === 'windows' && usesWindows) || (kind === 'github' && usesGithub)) {
        void this.connect(e.cfg.name);
      }
    }
  }

  /** Restarts the enabled servers created from a catalog entry (Playwright reads the portal secrets file at start). */
  restartCatalog(catalogId: string): void {
    for (const e of this.entries.values()) {
      if (e.cfg.enabled && e.cfg.catalogId === catalogId) {
        void this.connect(e.cfg.name);
      }
    }
  }

  private emit(name: string): void {
    bus.publish('mcp', this.status(name));
  }
}

export const upstream = new UpstreamManager();
