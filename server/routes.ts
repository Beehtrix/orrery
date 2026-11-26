import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { taskActions, withTaskActions } from './trackers/taskActions.js';
import { TRACKER_LABELS, jiraEmail, normalizeArea, searchPeople, searchWorkItems, trackerFor, trackerTokenKey } from './trackers/index.js';
import { TRACKER_KINDS, type TrackerKind } from './trackers/types.js';
import { AdoRestClient } from './trackers/azure-devops/rest.js';
import { isOpenState, refOf } from './trackers/common.js';
import { createSession, destroySession, isAuthenticated, passphraseSet, setPassphrase, verifyPassphrase } from './auth.js';
import { AUTOMATION_TEMPLATES, type Automation, scheduler } from './automations.js';
import { config } from './config.js';
import { all } from './db.js';
import { deployTaskEnv, deployTaskTitle, findDeployTask, releases } from './deploy/releases.js';
import { chooseEffort, chooseModel, effortAfterSwitch, engineModels, lastModels } from './engine/models.js';
import { ACP_AGENTS, acpApiKeySecret } from './engine/agents.js';
import { API_PRESETS, apiKeySecret } from './engine/openai.js';
import { codingAgent, engineSettings, isAcpEngine, listEngines, parseEngineId } from './engine/registry.js';
import type { EngineId } from './engine/types.js';
import { type AppEvent, bus, notify } from './events.js';
import { prLabels } from './flows/github.js';
import { configureGit } from './git.js';
import { listGithubOrgs, listGithubRepos } from './github.js';
import { agentNames, deleteLibraryFile, exportLibrary, importLibrary, LIBRARY_EXPORT_FORMAT, listLibrary, readLibraryFile, writeLibraryFile } from './library.js';
import { CATALOG, instantiate } from './mcp/catalog.js';
import { exportMcpConfig, importMcpConfig } from './mcp/importer.js';
import { forgetOAuth, hasOAuthTokens } from './mcp/oauth.js';
import { MASK, redact, unredact } from './mcp/store.js';
import type { McpServerConfig } from './mcp/types.js';
import { upstream } from './mcp/upstream.js';
import { portalsView, savePortals, type VendorPortal } from './portals.js';
import { type ImageInput, permissionLevel, runs } from './runs/manager.js';
import { browserFrame, IMAGE_TYPES, listBrowserFrames, readConsole, runImage } from './runs/live.js';
import { PERMISSION_LEVELS, type PermissionLevel } from './runs/permission.js';
import type { TestEnvironment } from './runs/prompts.js';
import type { ImplementMode, RunMeta } from './runs/run.js';
import { type AcpAgentId, type ApiConnection, type TrackerArea, type EngineSettings, type RepoConfig, defaults, secrets, settings } from './settings.js';
import type { FieldUpdate, WorkItem } from './trackers/types.js';
import {
  type ConsoleKind,
  type AwsSignIn,
  clearAwsSignIn,
  saveAwsSignIn,
  cancelConsole,
  getConsole,
  refreshKerberosTicket,
  saveGithubToken,
  saveWindowsSignIn,
  signInStatus,
  signOut,
  startConsole,
} from './signin/signin.js';
import { usageThisMonth } from './usage.js';
import { errorMessage, slug } from './util.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const body = <T>(req: FastifyRequest): T => (req.body ?? {}) as T;
const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];
const query = (req: FastifyRequest): Record<string, string | undefined> => req.query as Record<string, string | undefined>;

function str(value: unknown, name: string, max = 10_000): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `${name} is required`);
  }
  if (value.length > max) {
    throw new HttpError(400, `${name} is too long`);
  }
  return value;
}

const MAX_SIGN_OFF = 20;

function signOffList(value: unknown): { name: string; email: string }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const people = value
    .filter((p): p is { name: string; email: string } => typeof p?.name === 'string' && typeof p?.email === 'string' && !!p.name.trim() && /^[^\s@]+@[^\s@]+$/.test(p.email.trim()))
    .map((p) => ({ name: p.name.trim().slice(0, 200), email: p.email.trim().slice(0, 320) }));
  return people.filter((p, i) => people.findIndex((q) => q.email.toLowerCase() === p.email.toLowerCase()) === i).slice(0, MAX_SIGN_OFF);
}

const MAX_IMAGES = 5;
const MAX_IMAGE_BASE64 = 7_000_000;
const WITH_IMAGES_LIMIT = MAX_IMAGES * MAX_IMAGE_BASE64 + 1024 * 1024;

function images(value: unknown): ImageInput[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_IMAGES) {
    throw new HttpError(400, `images must be a list of at most ${MAX_IMAGES} images`);
  }
  return value.map((i: { mimeType?: unknown; data?: unknown }) => {
    if (typeof i?.mimeType !== 'string' || !IMAGE_TYPES[i.mimeType]) {
      throw new HttpError(400, 'Images must be PNG, JPEG, GIF or WebP');
    }
    if (typeof i.data !== 'string' || !i.data || i.data.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(i.data)) {
      throw new HttpError(400, 'Image data must be base64 and at most 5 MB');
    }
    return { mimeType: i.mimeType, data: i.data };
  });
}

/** Message text, optional when images are attached. */
function messageText(value: unknown, name: string, withImages: boolean): string {
  return withImages && (value === undefined || value === '') ? '' : str(value, name, 50_000);
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function validateServer(input: McpServerConfig): McpServerConfig {
  if (!NAME_RE.test(input.name ?? '')) {
    throw new HttpError(400, 'Name must be lowercase letters, digits, - or _ (max 48).');
  }
  if (!['stdio', 'http', 'sse'].includes(input.transport)) {
    throw new HttpError(400, 'Transport must be stdio, http or sse.');
  }
  if (input.transport === 'stdio' && !input.command?.trim()) {
    throw new HttpError(400, 'Command is required for stdio servers.');
  }
  if (input.transport !== 'stdio') {
    try {
      const u = new URL(input.url ?? '');
      if (!['http:', 'https:'].includes(u.protocol)) {
        throw new Error();
      }
    } catch {
      throw new HttpError(400, 'A valid http(s) URL is required for remote servers.');
    }
  }
  const rec = (r: unknown): Record<string, string> =>
    Object.fromEntries(Object.entries((r ?? {}) as Record<string, unknown>).filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), String(v ?? '')]));
  return {
    name: input.name,
    title: input.title,
    description: input.description,
    catalogId: input.catalogId,
    transport: input.transport,
    command: input.transport === 'stdio' ? input.command?.trim() : undefined,
    args: input.transport === 'stdio' ? (input.args ?? []).map(String) : undefined,
    cwd: input.cwd || undefined,
    url: input.transport !== 'stdio' ? input.url?.trim() : undefined,
    env: rec(input.env),
    headers: rec(input.headers),
    envTag: ['none', 'local', 'dev', 'stg', 'prd'].includes(input.envTag) ? input.envTag : 'none',
    readOnly: !!input.readOnly,
    toolAllow: (input.toolAllow ?? []).map(String),
    toolDeny: (input.toolDeny ?? []).map(String),
    oauth: !!input.oauth,
    useGithubAuth: !!input.useGithubAuth,
    enabled: input.enabled !== false,
    timeoutSec: input.timeoutSec ? Number(input.timeoutSec) : undefined,
  };
}

function area(name: string | undefined): TrackerArea {
  const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea);
  const chosen = areas.find((a) => a.name === name) ?? areas.find((a) => a.name === settings.get<string>('tracker.activeArea', '')) ?? areas[0];
  if (!chosen) {
    throw new HttpError(400, 'No work tracking board configured. Add one in Settings > Work tracking.');
  }
  return chosen;
}

/** Engine settings from the UI: known agents, well-formed API connections, a default that exists. */
function validEngineSettings(e: EngineSettings): EngineSettings {
  const apis: ApiConnection[] = (Array.isArray(e.apis) ? e.apis : []).map((c) => {
    const id = str(c.id, 'connection id', 40);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw new HttpError(400, 'Connection ids use lowercase letters, digits and dashes.');
    }
    if (!(c.preset in API_PRESETS)) {
      throw new HttpError(400, `Unknown preset ${String(c.preset).slice(0, 40)}`);
    }
    const endpoint = str(c.endpoint, 'endpoint', 500);
    if (!/^https?:\/\//i.test(endpoint)) {
      throw new HttpError(400, 'Endpoints must be http(s) URLs.');
    }
    return { id, name: str(c.name, 'connection name', 100), preset: c.preset, endpoint, model: String(c.model ?? '').slice(0, 200), authHeader: ['bearer', 'api-key', 'none'].includes(c.authHeader) ? c.authHeader : 'bearer' };
  });
  if (new Set(apis.map((c) => c.id)).size !== apis.length) {
    throw new HttpError(400, 'Connection ids must be unique.');
  }
  const acp: EngineSettings['acp'] = {};
  for (const [id, a] of Object.entries(e.acp ?? {})) {
    if (!(id in ACP_AGENTS) || !a) {
      continue;
    }
    acp[id as AcpAgentId] = {
      enabled: Boolean(a.enabled),
      command: a.command ? String(a.command).slice(0, 300) : undefined,
      args: Array.isArray(a.args) ? a.args.map(String).slice(0, 30) : undefined,
      model: a.model ? String(a.model).slice(0, 200) : undefined,
    };
  }
  const known = ['copilot', ...Object.entries(acp).filter(([, a]) => a?.enabled).map(([id]) => id), ...apis.map((c) => `api:${c.id}`)];
  if (!known.includes(e.default)) {
    throw new HttpError(400, 'The default engine must be Copilot, an enabled agent or an API connection.');
  }

  const coder = e.coder && (e.coder === 'copilot' || acp[e.coder]?.enabled) ? e.coder : undefined;

  return { default: e.default, coder, copilotModel: e.copilotModel || undefined, acp, apis };
}

function importFiles(): string[] {
  try {
    return existsSync(config.importDir)
      ? readdirSync(config.importDir).filter((f) => /\.jsonc?$/i.test(f) && statSync(path.join(config.importDir, f)).isFile())
      : [];
  } catch {
    return [];
  }
}

async function importText(text: string, overwrite: boolean): Promise<{ added: string[]; skipped: string[]; warnings: string[] }> {
  const result = importMcpConfig(text);
  const added: string[] = [];
  const skipped: string[] = [];
  for (const imported of result.servers) {
    let server: McpServerConfig;
    try {
      server = validateServer(imported);
    } catch (e) {
      result.warnings.push(`${imported.name || 'A server'}: skipped (${errorMessage(e)})`);
      continue;
    }
    if (upstream.config(server.name) && !overwrite) {
      skipped.push(server.name);
      continue;
    }
    await upstream.upsert(server);
    added.push(server.name);
  }
  return { added, skipped, warnings: result.warnings };
}

/** Imports every mounted config file once, when no servers exist yet. */
export async function autoImport(): Promise<void> {
  if (upstream.names().length > 0) {
    return;
  }
  for (const file of importFiles()) {
    try {
      const r = await importText(readFileSync(path.join(config.importDir, file), 'utf8'), false);
      console.log(`Imported ${r.added.length} MCP server(s) from ${file}`);
    } catch (e) {
      console.warn(`Could not import ${file}: ${errorMessage(e)}`);
    }
  }
}

function reconnectAfterSignIn(kind: 'windows' | 'github' | 'all' = 'all'): void {
  upstream.restartSignedIn(kind);
}

const workItemCache = new Map<string, { at: number; data: unknown }>();
const burndownCache = new Map<string, { at: number; data: unknown }>();

const hitOf = (w: Pick<WorkItem, 'id' | 'title' | 'type' | 'state'> & { key?: string; url?: string }): { id: number; key?: string; title: string; type: string; state: string; url?: string } => ({
  id: w.id,
  key: w.key,
  title: w.title,
  type: w.type,
  state: w.state,
  url: w.url,
});

/** The user story or bug a work item belongs to: itself, or a task's parent. */
async function taskParent(a: TrackerArea, id: number): Promise<WorkItem> {
  const wi = await runs.workItem(a, id);
  if (!wi) {
    throw new HttpError(404, 'Work item not found');
  }
  if (wi.type.toLowerCase() !== 'task') {
    return wi;
  }
  const parent = wi.parentId ? await runs.workItem(a, wi.parentId) : undefined;
  if (!parent) {
    throw new HttpError(400, `${refOf(wi)} has no user story or bug above it`);
  }
  return parent;
}

function settingsView(): Record<string, unknown> {
  const engine = engineSettings();
  return {
    engine,
    engines: listEngines(),
    acpAgents: Object.values(ACP_AGENTS).map((d) => ({ id: d.id, label: d.label, docs: d.docs, apiKeyEnv: d.apiKeyEnv, apiKeySet: secrets.has(acpApiKeySecret(d.id)) })),
    apiPresets: API_PRESETS,
    apiKeysSet: Object.fromEntries((engine.apis ?? []).map((c) => [c.id, secrets.has(apiKeySecret(c.id))])),
    areas: settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea),
    activeArea: settings.get<string>('tracker.activeArea', ''),
    trackers: TRACKER_KINDS.map((kind) => ({ kind, label: TRACKER_LABELS[kind], tokenSet: secrets.has(trackerTokenKey(kind)) })),
    jiraEmail: jiraEmail(),
    trackerServer: settings.get<string | null>('tracker.server', null),
    repos: settings.get<RepoConfig[]>('repos', defaults.repos),
    git: settings.get('git', { userName: '', userEmail: '' }),
    branchPrefix: settings.get<string>('git.branchPrefix', ''),
    maxReviewCycles: settings.get<number>('agents.maxReviewCycles', 1),
    permissionLevel: permissionLevel(),
    burndownBackground: settings.get<boolean>('ui.burndownBackground', true),
    agents: agentNames(),
    version: config.version,
    inContainer: config.inContainer,
    hostWorkspace: config.hostWorkspace?.hostPath ?? null,
    publicUrl: config.publicUrl,
  };
}

export function registerRoutes(app: FastifyInstance): void {
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err instanceof HttpError ? err.status : (err.statusCode ?? 500);
    if (status >= 500) {
      console.error(err);
    }
    void reply.code(status).send({ error: err.message });
  });

  // ---------- health and auth ----------
  app.get('/api/health', async () => ({ ok: true, version: config.version }));

  app.get('/api/auth/state', async (req) => ({
    passphraseSet: passphraseSet(),
    authenticated: isAuthenticated(req),
    authDisabled: config.authDisabled,
    setupCompleted: settings.get<boolean>('setup.completed', false),
  }));

  app.post('/api/auth/setup', async (req, reply) => {
    if (passphraseSet() && !isAuthenticated(req)) {
      throw new HttpError(403, 'A passphrase is already set');
    }
    setPassphrase(str(body<{ passphrase: string }>(req).passphrase, 'passphrase', 200));
    createSession(reply);
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    await new Promise((r) => setTimeout(r, 300));
    if (!verifyPassphrase(String(body<{ passphrase?: string }>(req).passphrase ?? ''))) {
      throw new HttpError(401, 'Wrong passphrase');
    }
    createSession(reply);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    destroySession(req, reply);
    return { ok: true };
  });

  // ---------- live events (SSE) ----------
  app.get('/api/events', (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const listener = (e: AppEvent): void => {
      reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    bus.on('event', listener);
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      bus.off('event', listener);
    });
  });

  app.post('/api/notifications/test', async (req, reply) => {
    const tag = (req.body as { tag?: unknown } | undefined)?.tag;
    if (typeof tag !== 'string' || !/^test-\d{1,20}$/.test(tag)) {
      return reply.code(400).send({ error: 'Invalid tag.' });
    }
    notify({ kind: 'agentInput', title: 'Orrery', body: 'Notifications work.', link: '/settings', tag });
    return { ok: true };
  });

  // ---------- setup ----------
  app.get('/api/setup/state', async () => {
    const mcp = upstream.statusList();
    return {
      completed: settings.get<boolean>('setup.completed', false),
      passphraseSet: passphraseSet(),
      signins: await signInStatus(),
      mcp: { total: mcp.length, connected: mcp.filter((s) => s.state === 'connected').length, failed: mcp.filter((s) => s.state === 'failed' || s.state === 'needs-auth').length },
      importFiles: importFiles(),
      settings: settingsView(),
    };
  });

  app.post('/api/setup/complete', async () => {
    settings.set('setup.completed', true);
    return { ok: true };
  });

  app.post('/api/setup/import-file', async (req) => {
    const file = str(body<{ file: string }>(req).file, 'file', 200);
    if (!importFiles().includes(file)) {
      throw new HttpError(404, 'File not found in the import folder');
    }
    return importText(readFileSync(path.join(config.importDir, file), 'utf8'), !!body<{ overwrite?: boolean }>(req).overwrite);
  });

  // ---------- sign-ins ----------
  app.get('/api/signins', async () => signInStatus());

  app.post('/api/signins/:kind/start', async (req) => {
    const kind = param(req, 'kind') as ConsoleKind;
    if (!['github', 'azure', 'aws', 'copilot'].includes(kind)) {
      throw new HttpError(400, 'Unknown sign-in');
    }
    const tenant = body<{ tenant?: string }>(req).tenant;
    if (tenant && !/^[\w.-]{1,100}$/.test(tenant)) {
      throw new HttpError(400, 'Invalid tenant');
    }
    return startConsole(kind, { tenant }, (ok) => ok && reconnectAfterSignIn(kind === 'azure' || kind === 'aws' ? 'all' : 'github'));
  });

  app.get('/api/consoles/:id', async (req) => {
    const state = getConsole(param(req, 'id'));
    if (!state) {
      throw new HttpError(404, 'Not found');
    }
    return state;
  });

  app.post('/api/consoles/:id/cancel', async (req) => {
    cancelConsole(param(req, 'id'));
    return { ok: true };
  });

  app.post('/api/signins/github/token', async (req) => {
    saveGithubToken(str(body<{ token: string }>(req).token, 'token', 500));
    reconnectAfterSignIn('github');
    return signInStatus();
  });

  app.post('/api/signins/windows', async (req) => {
    const b = body<{ domain: string; realm: string; user: string; password?: string }>(req);
    const result = await saveWindowsSignIn({ domain: str(b.domain, 'domain', 100), realm: str(b.realm, 'realm', 200), user: str(b.user, 'user', 200), password: b.password });
    reconnectAfterSignIn('windows');
    return result;
  });

  app.post('/api/signins/windows/refresh', async () => refreshKerberosTicket());

  app.post('/api/signins/aws', async (req) => {
    try {
      saveAwsSignIn(body<AwsSignIn & { secretAccessKey?: string; sessionToken?: string }>(req));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    reconnectAfterSignIn('all');
    return signInStatus();
  });

  app.post('/api/signins/:kind/signout', async (req) => {
    const kind = param(req, 'kind');
    if (kind === 'aws') {
      clearAwsSignIn();
      reconnectAfterSignIn('all');
      return signInStatus();
    }
    if (!['github', 'azure', 'windows'].includes(kind)) {
      throw new HttpError(400, 'Unknown sign-in');
    }
    await signOut(kind as 'github' | 'azure' | 'windows');
    reconnectAfterSignIn(kind === 'azure' ? 'all' : (kind as 'github' | 'windows'));
    return signInStatus();
  });

  // ---------- MCP servers ----------
  app.get('/api/mcp', async () => upstream.statusList().map((s) => ({ ...s, oauthSignedIn: hasOAuthTokens(s.name) })));
  app.get('/api/mcp-catalog', async () => CATALOG);
  app.get('/api/mcp-export', async () => exportMcpConfig(upstream.names().flatMap((n) => upstream.config(n) ?? [])));

  app.get('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    const cfg = upstream.config(name);
    if (!cfg) {
      throw new HttpError(404, 'Unknown server');
    }
    return { config: redact(cfg), status: upstream.status(name), tools: upstream.tools(name), logs: upstream.logs(name).slice(-100), oauthSignedIn: hasOAuthTokens(name) };
  });

  app.put('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    const incoming = { ...body<McpServerConfig>(req), name: body<McpServerConfig>(req).name ?? name };
    const existing = upstream.config(name);
    const cfg = validateServer(unredact(incoming, existing));
    if (cfg.name !== name) {
      if (upstream.config(cfg.name)) {
        throw new HttpError(409, `A server named ${cfg.name} already exists`);
      }
      await upstream.remove(name);
    }
    await upstream.upsert(cfg);
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp', async (req) => {
    const cfg = validateServer(body<McpServerConfig>(req));
    if (upstream.config(cfg.name)) {
      throw new HttpError(409, `A server named ${cfg.name} already exists`);
    }
    await upstream.upsert(cfg);
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp/from-catalog', async (req) => {
    const b = body<{ catalogId: string; name?: string; values?: Record<string, string> }>(req);
    const entry = CATALOG.find((c) => c.id === b.catalogId);
    if (!entry) {
      throw new HttpError(400, 'Unknown catalog entry');
    }
    const name = slug(b.name || entry.defaultName);
    if (upstream.config(name)) {
      throw new HttpError(409, `A server named ${name} already exists`);
    }
    let cfg: McpServerConfig;
    try {
      cfg = validateServer(instantiate(entry.id, name, b.values ?? {}));
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(400, errorMessage(e));
    }
    await upstream.upsert(cfg);
    return upstream.status(name);
  });

  app.post('/api/mcp-import', async (req) => {
    const b = body<{ text: string; overwrite?: boolean }>(req);
    try {
      return await importText(str(b.text, 'text', 500_000), !!b.overwrite);
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(400, `Could not import: ${errorMessage(e)}`);
    }
  });

  app.delete('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    await upstream.remove(name);
    forgetOAuth(name);
    return { ok: true };
  });

  app.post('/api/mcp/:name/reconnect', async (req) => {
    const name = param(req, 'name');
    if (!upstream.config(name)) {
      throw new HttpError(404, 'Unknown server');
    }
    await upstream.connect(name);
    return upstream.status(name);
  });

  app.post('/api/mcp/:name/enabled', async (req) => {
    const cfg = upstream.config(param(req, 'name'));
    if (!cfg) {
      throw new HttpError(404, 'Unknown server');
    }
    await upstream.upsert({ ...cfg, enabled: !!body<{ enabled: boolean }>(req).enabled });
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp/:name/oauth/start', async (req) => {
    try {
      return { url: await upstream.startOAuth(param(req, 'name')) };
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/mcp/:name/oauth/forget', async (req) => {
    const name = param(req, 'name');
    forgetOAuth(name);
    void upstream.connect(name);
    return { ok: true };
  });

  app.post('/api/mcp/:name/call', async (req) => {
    const b = body<{ tool: string; args?: Record<string, unknown> }>(req);
    return upstream.callTool(param(req, 'name'), str(b.tool, 'tool', 200), b.args ?? {}, 'ui');
  });

  app.get('/oauth/callback', async (req, reply) => {
    const q = query(req);
    const html = (title: string, text: string): string =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;padding:40px"><h2>${title}</h2><p>${text}</p><script>setTimeout(()=>window.close(),3000)</script>`;
    const escape = (s: string): string => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
    if (q.error || !q.code || !q.state) {
      return reply.type('text/html').code(400).send(html('Sign-in failed', escape(q.error_description ?? q.error ?? 'Missing code')));
    }
    try {
      const name = await upstream.finishOAuth(q.state, q.code);
      return reply.type('text/html').send(html('Signed in', `${escape(name)} is connected. You can close this tab.`));
    } catch (e) {
      return reply.type('text/html').code(400).send(html('Sign-in failed', escape(errorMessage(e))));
    }
  });

  // ---------- runs and chat ----------
  app.get('/api/runs', async (req) => {
    const q = query(req);
    return runs.list(Math.min(500, Number(q.limit ?? 100)), q.kind);
  });

  app.get('/api/runs/tree', async (req) => runs.tree(query(req).archived === '1'));

  app.post('/api/runs/archive', async (req) => {
    const b = body<{ ids?: unknown; archived?: boolean }>(req);
    if (!Array.isArray(b.ids)) {
      throw new HttpError(400, 'ids must be a list of run ids');
    }
    const ids = b.ids.filter((i): i is string => typeof i === 'string').slice(0, 1000);
    return { changed: runs.archive(ids, b.archived !== false) };
  });

  app.get('/api/runs/:id', async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    return { snapshot: run.snapshot(), transcript: run.transcript };
  });

  // Live view of what the agent runs: `orrery-live` console output and the browser frames.
  app.get('/api/runs/:id/console', async (req) => {
    try {
      return readConsole(param(req, 'id'), Math.max(0, Number(query(req).offset ?? 0) || 0));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });
  app.get('/api/runs/:id/browser', async (req) => {
    try {
      return listBrowserFrames(param(req, 'id'));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });
  app.get('/api/runs/:id/browser/:n', async (req, reply) => {
    let frame: ReturnType<typeof browserFrame>;
    try {
      frame = browserFrame(param(req, 'id'), Number(param(req, 'n')));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    if (!frame || !existsSync(frame.file)) {
      throw new HttpError(404, 'Frame not found');
    }
    return reply.type(frame.mimeType).header('Cache-Control', 'private, max-age=86400, immutable').send(readFileSync(frame.file));
  });

  app.post('/api/chat', { bodyLimit: WITH_IMAGES_LIMIT }, async (req) => {
    const b = body<{ message: string; images?: unknown; servers?: string[]; environment?: string; engine?: EngineId; model?: string; effort?: string }>(req);
    const pasted = images(b.images);
    let engine: EngineId | undefined;
    let model: string | undefined;
    let effort: string | undefined;
    try {
      engine = parseEngineId(b.engine);
      const chosen = engine ?? engineSettings().default;
      model = chooseModel('chat', b.model, chosen);
      effort = isAcpEngine(chosen) ? chooseEffort(model, b.effort, chosen) : undefined;
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    const run = runs.createChat({
      message: messageText(b.message, 'message', pasted.length > 0),
      images: pasted,
      servers: Array.isArray(b.servers) ? b.servers.filter((s) => upstream.config(s)) : undefined,
      environment: ['dev', 'stg', 'prd', 'local'].includes(b.environment ?? '') ? b.environment : undefined,
      engine,
      model,
      effort,
    });
    return run.snapshot();
  });

  app.get('/api/usage', async () => usageThisMonth());

  app.post('/api/pr-labels', async (req) => {
    const urls = (req.body as { urls?: unknown })?.urls;
    return prLabels(Array.isArray(urls) ? urls.filter((u): u is string => typeof u === 'string').slice(0, 100) : []);
  });

  app.get('/api/models', async (req) => {
    const q = query(req);
    const s = engineSettings();
    const engine = typeof q.engine === 'string' && q.engine ? q.engine : s.default;
    if (!listEngines().some((e) => e.id === engine)) {
      throw new HttpError(400, 'Unknown engine');
    }
    const configured = engine === 'copilot' ? s.copilotModel : isAcpEngine(engine) ? s.acp?.[engine]?.model : s.apis?.find((c) => `api:${c.id}` === engine)?.model;
    try {
      const list = await engineModels(engine, !!q.refresh);
      return { ...list, engine, configured: configured ?? null, last: lastModels() };
    } catch (e) {
      throw new HttpError(502, `Could not list the models of ${engine}: ${errorMessage(e)}`);
    }
  });

  app.post('/api/runs/:id/message', { bodyLimit: WITH_IMAGES_LIMIT }, async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    const b = body<{ text: string; images?: unknown }>(req);
    const pasted = images(b.images);
    void runs.send(run, messageText(b.text, 'text', pasted.length > 0), pasted);
    return run.snapshot();
  });

  app.post('/api/runs/:id/restore', async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    try {
      runs.restore(run, Number(body<{ ts?: unknown }>(req).ts));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { snapshot: run.snapshot(), transcript: run.transcript };
  });

  app.post('/api/runs/:id/fork', async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    try {
      return runs.fork(run, Number(body<{ ts?: unknown }>(req).ts)).snapshot();
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  /** Model, reasoning effort, MCP servers and environment of a chat, from its next message on. */
  app.post('/api/runs/:id/settings', async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    const b = body<{ model?: unknown; effort?: unknown; servers?: unknown; environment?: unknown }>(req);
    const change: Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>> = {};
    try {
      const engine = run.meta.engine ?? engineSettings().default;
      if ((b.model !== undefined || b.effort !== undefined) && !isAcpEngine(engine)) {
        throw new Error('Only agent chats can change their model here');
      }
      if (b.model !== undefined) {
        change.model = chooseModel('chat', b.model, engine);
        change.effort = effortAfterSwitch(change.model, run.meta.effort, engine);
      }
      if (b.effort !== undefined) {
        change.effort = chooseEffort('model' in change ? change.model : run.meta.model, b.effort, engine);
      }
      if (b.servers !== undefined) {
        if (!Array.isArray(b.servers)) {
          throw new Error('servers must be a list of MCP server names');
        }
        change.servers = [...new Set(b.servers.filter((s): s is string => typeof s === 'string' && !!upstream.config(s)))];
      }
      if (b.environment !== undefined) {
        change.environment = typeof b.environment === 'string' && ['dev', 'stg', 'prd', 'local'].includes(b.environment) ? b.environment : undefined;
      }
      runs.configureChat(run, change);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return run.snapshot();
  });

  app.get('/api/runs/:id/images/:name', async (req, reply) => {
    let image: ReturnType<typeof runImage>;
    try {
      image = runImage(param(req, 'id'), param(req, 'name'));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    if (!image || !existsSync(image.file)) {
      throw new HttpError(404, 'Image not found');
    }
    return reply.type(image.mimeType).header('Cache-Control', 'private, max-age=86400, immutable').send(readFileSync(image.file));
  });

  /** Starts the same task again as a new run (the old transcript stays). */
  app.post('/api/runs/:id/restart', async (req) => {
    const run = runs.get(param(req, 'id'));
    if (!run) {
      throw new HttpError(404, 'Run not found');
    }
    if (run.busy) {
      throw new HttpError(409, 'Stop the run before restarting it');
    }
    const m = run.meta;
    if (!m.workItemId) {
      throw new HttpError(400, 'Only runs started from a work item can be restarted');
    }
    const a = area(m.areaName);
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === m.repo);
    try {
      switch (run.kind) {
        case 'test':
          return (await runs.startTest(a, m.workItemId, (m.environment as TestEnvironment) ?? 'dev', repo)).snapshot();
        case 'implement':
          if (!repo) {
            throw new Error(`Repository ${m.repo ?? ''} is no longer configured in Settings`);
          }
          return (await runs.startImplement(a, m.workItemId, repo, m.implementMode)).snapshot();
        case 'subtask':
          return (await runs.startSubtask(a, m.workItemId, m.auto, m.instructions)).snapshot();
        default:
          throw new Error(`A ${run.kind} run cannot be restarted from here`);
      }
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/runs/:id/permission', async (req) => {
    const run = runs.get(param(req, 'id'));
    const b = body<{ id: string; allow: boolean }>(req);
    if (!run?.resolvePermission(String(b.id), !!b.allow)) {
      throw new HttpError(404, 'No pending permission');
    }
    return run.snapshot();
  });

  app.post('/api/runs/:id/stop', async (req) => {
    await runs.stop(param(req, 'id'));
    return { ok: true };
  });

  app.delete('/api/runs/:id', async (req) => {
    await runs.delete(param(req, 'id'));
    return { ok: true };
  });

  // ---------- work items ----------
  app.get('/api/workitems', async (req) => {
    const q = query(req);
    const a = area(q.area);
    const view = q.view === 'backlog' ? 'backlog' : 'sprint';
    const key = `${a.name}|${view}|${q.iteration ?? ''}`;
    const cached = workItemCache.get(key);
    if (cached && !q.refresh && Date.now() - cached.at < 120_000) {
      return cached.data;
    }
    try {
      const snapshot = await runs.loadWorkItems(a, view, q.iteration || undefined);
      const data = { area: a.name, ...snapshot, items: snapshot.items.map(withTaskActions) };
      workItemCache.set(key, { at: Date.now(), data });
      return data;
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/burndown', async (req) => {
    const q = query(req);
    const a = area(q.area);
    const cached = burndownCache.get(a.name);
    if (cached && !q.refresh && Date.now() - cached.at < 10 * 60_000) {
      return cached.data;
    }
    try {
      const tracker = trackerFor(a);
      const sprint = tracker.burndown ? (await tracker.load('sprint')).iteration : undefined;
      const data = { area: a.name, sprint: sprint ?? null, points: sprint && tracker.burndown ? await tracker.burndown(sprint) : [] };
      burndownCache.set(a.name, { at: Date.now(), data });
      return data;
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/states', async (req) => {
    const q = query(req);
    try {
      return await runs.workItemStates(area(q.area), str(q.type, 'type', 100));
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.put('/api/workitems/:id/state', async (req) => {
    const b = body<{ area?: string; state: string; completedWork?: number; closing?: boolean }>(req);
    const a = area(b.area);
    const fields: FieldUpdate = { state: str(b.state, 'state', 100) };
    if (b.completedWork !== undefined) {
      const hours = Number(b.completedWork);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 1000) {
        throw new HttpError(400, 'completedWork must be a number of hours between 0 and 1000');
      }
      fields.completedWork = String(hours);
    }
    // Some processes want 0 on close, others an empty field: updateWorkItem clears it on InvalidNotEmpty.
    if (b.closing || b.completedWork !== undefined) {
      fields.remainingWork = '0';
    }
    try {
      const item = await runs.updateWorkItem(a, Number(param(req, 'id')), fields);
      releases.invalidate([Number(param(req, 'id')), ...(item?.parentId ? [item.parentId] : [])]);
      [...workItemCache.keys()].filter((k) => k.startsWith(`${a.name}|`)).forEach((k) => workItemCache.delete(k));
      return item && withTaskActions(item);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.put('/api/workitems/:id/assignee', async (req) => {
    const b = body<{ area?: string; assignee: string }>(req);
    const a = area(b.area);
    const assignee = String(b.assignee ?? '').trim();
    if (assignee.length > 256) {
      throw new HttpError(400, 'assignee is too long');
    }
    try {
      const item = await runs.updateWorkItem(a, Number(param(req, 'id')), { assignee });
      [...workItemCache.keys()].filter((k) => k.startsWith(`${a.name}|`)).forEach((k) => workItemCache.delete(k));
      return item && withTaskActions(item);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/members', async (req) => runs.teamMembers(area(query(req).area)));

  // Open "Deploy to <env>" tasks of the current sprint: the work items waiting for this release.
  app.get('/api/workitems/deploy-suggestions', async (req) => {
    const env = query(req).env;
    if (env !== 'stg' && env !== 'prd') {
      throw new HttpError(400, 'env must be stg or prd');
    }
    try {
      const { items } = await runs.loadWorkItems(area(query(req).area), 'sprint');
      const byId = new Map(items.map((w) => [w.id, w]));
      return {
        items: items
          .filter((w) => w.type.toLowerCase() === 'task' && isOpenState(w.state) && deployTaskEnv(w.title) === env)
          .map((w) => ({ id: w.id, key: w.key, title: w.title, type: w.type, state: w.state, parentId: w.parentId, parentTitle: w.parentId ? byId.get(w.parentId)?.title : undefined })),
      };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  // The story behind a picked work item and its "Deploy to <env>" task, so the New deployment dialog can offer it or create it.
  app.get('/api/workitems/:id/deploy-task', async (req) => {
    const q = query(req);
    if (q.env !== 'stg' && q.env !== 'prd') {
      throw new HttpError(400, 'env must be stg or prd');
    }
    const a = area(q.area);
    try {
      const parent = await taskParent(a, Number(param(req, 'id')));
      const existing = findDeployTask(
        (await runs.workItemChildren(a, parent.id)).filter((w) => w.type.toLowerCase() === 'task'),
        q.env,
      );
      return { parent: hitOf(parent), existing: existing && { ...hitOf(existing), parentId: parent.id, parentTitle: parent.title }, title: deployTaskTitle(q.env) };
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(502, errorMessage(e));
    }
  });

  // A task under a user story or bug, in its area and sprint, assigned to you by default.
  app.post('/api/workitems/:id/tasks', async (req) => {
    const b = body<{ area?: string; title: string; assignToMe?: boolean }>(req);
    const title = str(b.title, 'title', 255).trim();
    if (!title) {
      throw new HttpError(400, 'title is required');
    }
    const a = area(b.area);
    try {
      const parent = await runs.workItem(a, Number(param(req, 'id')));
      if (!parent) {
        throw new HttpError(404, 'Work item not found');
      }
      if (parent.type.toLowerCase() === 'task') {
        throw new HttpError(400, 'A task goes under a user story or bug, not under another task');
      }
      const me = b.assignToMe === false ? undefined : (await runs.teamMembers(a)).me;
      const id = await runs.createChildTask(a, parent, title, undefined, me?.email ? { assignee: me.email } : {});
      releases.invalidate([parent.id]);
      [...workItemCache.keys()].filter((k) => k.startsWith(`${a.name}|`)).forEach((k) => workItemCache.delete(k));
      const created = await runs.workItem(a, id).catch(() => undefined);
      return { ...hitOf(created ?? { id, title, type: 'Task', state: 'New' }), parentId: parent.id, parentTitle: parent.title };
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/workitems/search', async (req) => {
    const text = (query(req).q ?? '').trim().slice(0, 200);
    if (!text) {
      return { items: [] };
    }
    try {
      const found = await searchWorkItems(area(query(req).area), text);
      return { items: found.map((w) => ({ id: w.id, key: w.key, title: w.title, type: w.type, state: w.state, parentId: w.parentId })) };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  // Choices for the area settings, read with the user's Azure DevOps sign-in.
  const adoOptions = async <T>(req: FastifyRequest, need: ('organization' | 'project' | 'team')[], read: (c: AdoRestClient) => Promise<T>): Promise<T> => {
    const q = query(req);
    const scope = { organization: '', project: '', team: '' };
    for (const key of need) {
      scope[key] = str(q[key], key, 200);
    }
    try {
      return await read(new AdoRestClient({ ...scope, name: '', provider: 'azure-devops', areaPath: '', workItemTypes: [], stateAfterPullRequest: '' }));
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  };
  app.get('/api/ado/organizations', async (req) => adoOptions(req, [], (c) => c.organizations()));
  app.get('/api/ado/projects', async (req) => adoOptions(req, ['organization'], (c) => c.projects()));
  app.get('/api/ado/teams', async (req) => adoOptions(req, ['organization', 'project'], (c) => c.teams()));
  app.get('/api/ado/team-options', async (req) => adoOptions(req, ['organization', 'project', 'team'], (c) => c.teamOptions()));

  app.get('/api/people', async (req) => {
    const text = (query(req).q ?? '').trim();
    if (text.length < 2) {
      return { people: [] };
    }
    try {
      const { organization, provider } = query(req);
      // Boards not saved yet are searched by their organization.
      const target = organization
        ? normalizeArea({ name: '', provider: (provider as TrackerKind) ?? 'azure-devops', organization: str(organization, 'organization', 200), project: query(req).project ?? '', team: '', areaPath: '', workItemTypes: [], stateAfterPullRequest: '' })
        : area(query(req).area);
      return { people: await searchPeople(target, text.slice(0, 100)) };
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.put('/api/areas/:name/sign-off', async (req) => {
    const name = param(req, 'name');
    const areas = settings.get<TrackerArea[]>('tracker.areas', defaults.areas);
    if (!areas.some((a) => a.name === name)) {
      throw new HttpError(404, `Area ${name} not found`);
    }
    const signOff = signOffList(body<{ signOff?: unknown }>(req).signOff);
    settings.set(
      'tracker.areas',
      areas.map((a) => (a.name === name ? { ...a, signOff } : a)),
    );
    return { signOff };
  });

  app.post('/api/workitems/:id/implement', async (req) => {
    const b = body<{ area?: string; repo: string; mode?: ImplementMode; model?: string }>(req);
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === b.repo);
    if (!repo) {
      throw new HttpError(400, 'Pick one of the repositories configured in Settings');
    }
    const mode = b.mode ?? 'container';
    if (!['container', 'local', 'vscode'].includes(mode)) {
      throw new HttpError(400, 'mode must be container, local or vscode');
    }
    try {
      const model = mode === 'vscode' ? undefined : chooseModel('implement', b.model, codingAgent());
      const a = area(b.area);
      const id = Number(param(req, 'id'));
      const wi = await runs.workItem(a, id);
      if (wi && taskActions(wi)?.implement === false) {
        throw new Error(`#${id} "${wi.title}" (${wi.state}) is not a task to implement`);
      }
      const run = await runs.startImplement(a, id, repo, mode, model);
      // The run moves the task to Active shortly after starting, so drop the cached lists.
      setTimeout(() => [...workItemCache.keys()].filter((k) => k.startsWith(`${a.name}|`)).forEach((k) => workItemCache.delete(k)), 5000);
      return run.snapshot();
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/workitems/:id/subtask', async (req) => {
    const b = body<{ area?: string; instructions?: string }>(req);
    return (await runs.startSubtask(area(b.area), Number(param(req, 'id')), false, b.instructions)).snapshot();
  });

  app.post('/api/workitems/sprint-estimate', async (req) => {
    const b = body<{ area?: string; iteration?: string }>(req);
    try {
      return await runs.startSprintEstimate(area(b.area), b.iteration || undefined);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  app.post('/api/workitems/:id/test', async (req) => {
    const b = body<{ area?: string; environment: TestEnvironment; repo?: string }>(req);
    if (!['dev', 'staging', 'local'].includes(b.environment)) {
      throw new HttpError(400, 'environment must be dev, staging or local');
    }
    const repo = settings.get<RepoConfig[]>('repos', defaults.repos).find((r) => r.name === b.repo);
    if (b.environment === 'local' && !repo) {
      throw new HttpError(400, 'Pick one of the repositories configured in Settings to test locally');
    }
    const a = area(b.area);
    const id = Number(param(req, 'id'));
    const wi = await runs.workItem(a, id);
    const allowed = wi && taskActions(wi)?.test;
    if (allowed && !allowed.includes(b.environment)) {
      throw new HttpError(400, `#${id} "${wi.title}" has no ${b.environment} test${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
    }
    return (await runs.startTest(a, id, b.environment, repo)).snapshot();
  });

  // ---------- automations ----------
  app.get('/api/automations', async () => scheduler.list());
  app.get('/api/automation-templates', async () => AUTOMATION_TEMPLATES);
  app.post('/api/automations', async (req) => {
    try {
      return scheduler.save({ ...body<Partial<Automation>>(req), id: undefined });
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });
  app.put('/api/automations/:id', async (req) => {
    if (!scheduler.get(param(req, 'id'))) {
      throw new HttpError(404, 'Automation not found');
    }
    try {
      return scheduler.save({ ...body<Partial<Automation>>(req), id: param(req, 'id') });
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });
  app.delete('/api/automations/:id', async (req) => {
    scheduler.delete(param(req, 'id'));
    return { ok: true };
  });
  app.post('/api/automations/:id/run', async (req) => {
    const run = scheduler.trigger(param(req, 'id'), 'manual');
    return run?.snapshot() ?? { ok: true };
  });

  // ---------- agents and skills ----------
  app.get('/api/library', async () => listLibrary());
  app.get('/api/library/file', async (req) => {
    try {
      return { path: query(req).path, content: readLibraryFile(String(query(req).path)) };
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });
  app.put('/api/library/file', async (req) => {
    const b = body<{ path: string; content: string }>(req);
    try {
      writeLibraryFile(str(b.path, 'path', 300), String(b.content ?? ''));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { ok: true };
  });
  app.delete('/api/library/file', async (req) => {
    try {
      deleteLibraryFile(String(query(req).path));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { ok: true };
  });
  app.get('/api/library/export', async (req, reply) => {
    const paths = String(query(req).paths ?? '')
      .split(',')
      .filter(Boolean);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="orrery-library-${new Date().toISOString().slice(0, 10)}.json"`)
      .send(JSON.stringify(exportLibrary(paths), null, 2));
  });
  app.post('/api/library/import', async (req) => {
    const b = body<{ format?: unknown; files?: unknown; overwrite?: unknown }>(req);
    if (b.format !== undefined && b.format !== LIBRARY_EXPORT_FORMAT) {
      throw new HttpError(400, 'Not a Orrery agents and skills export');
    }
    const files = Array.isArray(b.files) ? (b.files as { path?: unknown; content?: unknown }[]) : [];
    if (!files.length || files.length > 500 || files.some((f) => typeof f?.path !== 'string' || typeof f.content !== 'string')) {
      throw new HttpError(400, 'files must be 1 to 500 { path, content } entries');
    }
    try {
      return importLibrary(files as { path: string; content: string }[], b.overwrite === true);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
  });

  // ---------- settings ----------
  app.get('/api/github/repos', async (req) => {
    try {
      return await listGithubRepos(!!query(req).refresh);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });
  app.get('/api/github/orgs', async (req) => {
    try {
      return await listGithubOrgs(!!query(req).refresh);
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
  });

  app.get('/api/settings', async () => settingsView());
  app.put('/api/settings', async (req) => {
    const b = body<{
      engine?: EngineSettings;
      apiKeys?: Record<string, string>;
      acpKeys?: Partial<Record<AcpAgentId, string>>;
      trackerTokens?: Partial<Record<TrackerKind, string>>;
      jiraEmail?: string;
      areas?: TrackerArea[];
      activeArea?: string;
      trackerServer?: string | null;
      repos?: RepoConfig[];
      git?: { userName?: string; userEmail?: string };
      branchPrefix?: string;
      maxReviewCycles?: number;
      permissionLevel?: PermissionLevel;
      burndownBackground?: boolean;
    }>(req);
    if (b.engine) {
      settings.set('engine', validEngineSettings(b.engine));
    }
    for (const [id, key] of Object.entries(b.apiKeys ?? {})) {
      if (key !== MASK && (engineSettings().apis ?? []).some((c) => c.id === id)) {
        secrets.set(apiKeySecret(id), key || undefined);
      }
    }
    for (const [id, key] of Object.entries(b.acpKeys ?? {})) {
      if (key !== MASK && id in ACP_AGENTS) {
        secrets.set(acpApiKeySecret(id as AcpAgentId), key || undefined);
      }
    }
    for (const [kind, token] of Object.entries(b.trackerTokens ?? {})) {
      if (token !== MASK && TRACKER_KINDS.includes(kind as TrackerKind)) {
        secrets.set(trackerTokenKey(kind as TrackerKind), token || undefined);
      }
    }
    if (b.jiraEmail !== undefined) {
      settings.set('tracker.jira.email', String(b.jiraEmail).trim().slice(0, 200));
    }
    if (b.areas) {
      settings.set(
        'tracker.areas',
        b.areas.map((a) => {
          const provider = a.provider ?? 'azure-devops';
          if (!TRACKER_KINDS.includes(provider)) {
            throw new HttpError(400, `Unknown tracker ${String(provider).slice(0, 40)}`);
          }
          return {
            name: str(a.name, 'board name', 100),
            provider,
            organization: provider === 'linear' ? (a.organization ?? '') : str(a.organization, 'organization', 200),
            project: str(a.project, 'project', 200),
            team: a.team ?? '',
            areaPath: a.areaPath ?? '',
            workItemTypes: (a.workItemTypes ?? []).map(String).filter(Boolean),
            stateAfterPullRequest: a.stateAfterPullRequest || (provider === 'azure-devops' ? 'Resolved' : ''),
            signOff: signOffList(a.signOff),
          };
        }),
      );
    }
    if (b.activeArea !== undefined) {
      settings.set('tracker.activeArea', b.activeArea);
    }
    if (b.trackerServer !== undefined) {
      settings.set('tracker.server', b.trackerServer || null);
    }
    if (b.repos) {
      settings.set(
        'repos',
        b.repos.map((r) => {
          const url = str(r.url, 'repository URL', 500);
          if (!/^https:\/\//i.test(url)) {
            throw new HttpError(400, 'Repository URLs must use https');
          }
          return { name: str(r.name, 'repository name', 100), url };
        }),
      );
    }
    if (b.git) {
      settings.set('git', { userName: b.git.userName ?? '', userEmail: b.git.userEmail ?? '' });
      await configureGit({ name: b.git.userName, email: b.git.userEmail });
    }
    if (b.branchPrefix !== undefined) {
      settings.set('git.branchPrefix', b.branchPrefix.replace(/[^\w./-]/g, ''));
    }
    if (b.maxReviewCycles !== undefined) {
      settings.set('agents.maxReviewCycles', Math.max(0, Math.min(5, Number(b.maxReviewCycles) || 0)));
    }
    if (b.permissionLevel !== undefined) {
      if (!PERMISSION_LEVELS.includes(b.permissionLevel)) {
        throw new HttpError(400, 'Unknown permission level');
      }
      settings.set('agents.permissionLevel', b.permissionLevel);
    }
    if (b.burndownBackground !== undefined) {
      settings.set('ui.burndownBackground', Boolean(b.burndownBackground));
    }
    workItemCache.clear();
    return settingsView();
  });

  // ---------- vendor portals (end-to-end test verification) ----------
  app.get('/api/portals', async () => portalsView());
  app.put('/api/portals', async (req) => {
    const b = body<{ portals?: (Partial<VendorPortal> & { password?: string; totpSecret?: string })[] }>(req);
    if (!Array.isArray(b.portals)) {
      throw new HttpError(400, 'portals is required');
    }
    const before = portalsView().map((p) => p.id).join();
    try {
      savePortals(b.portals);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    // The browser server reads the portal secrets at start; restarting it interrupts running tests, so only when they changed.
    if (b.portals.some((p) => p.password !== undefined || p.totpSecret !== undefined) || portalsView().map((p) => p.id).join() !== before) {
      upstream.restartCatalog('playwright');
    }
    return portalsView();
  });

  // ---------- audit ----------
  app.get('/api/audit', async (req) => {
    const q = query(req);
    const limit = Math.min(1000, Number(q.limit ?? 200));
    return q.server
      ? all('SELECT * FROM tool_calls WHERE server = ? ORDER BY ts DESC LIMIT ?', q.server, limit)
      : all('SELECT * FROM tool_calls ORDER BY ts DESC LIMIT ?', limit);
  });
}
