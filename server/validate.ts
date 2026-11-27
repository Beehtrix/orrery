import type { McpServerConfig } from './mcp/types.js';
import { ACP_AGENTS } from './engine/agents.js';
import { API_PRESETS } from './engine/openai.js';
import { agentEnabled, apiEnabled } from './engine/registry.js';
import type { AcpAgentId, ApiConnection, EngineSettings, RepoConfig, TrackerArea } from './settings.js';
import { TRACKER_PROFILES } from './trackers/profiles.js';
import { TRACKER_KINDS } from './trackers/types.js';

/** An error the routes answer with 400. */
export function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function str(value: unknown, name: string, max = 10_000): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw badRequest(`${name} is required`);
  }
  if (value.length > max) {
    throw badRequest(`${name} is too long`);
  }
  return value;
}

const MAX_SIGN_OFF = 20;

export function signOffList(value: unknown): { name: string; email: string }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const people = value
    .filter((p): p is { name: string; email: string } => typeof p?.name === 'string' && typeof p?.email === 'string' && !!p.name.trim() && /^[^\s@]+@[^\s@]+$/.test(p.email.trim()))
    .map((p) => ({ name: p.name.trim().slice(0, 200), email: p.email.trim().slice(0, 320) }));
  return people.filter((p, i) => people.findIndex((q) => q.email.toLowerCase() === p.email.toLowerCase()) === i).slice(0, MAX_SIGN_OFF);
}

export function validateArea(a: Partial<TrackerArea>): TrackerArea {
  const provider = a.provider ?? 'azure-devops';
  if (!TRACKER_KINDS.includes(provider)) {
    throw badRequest(`Unknown tracker ${String(provider).slice(0, 40)}`);
  }
  // Which fields a board needs comes from the tracker's connection form.
  const required = (key: 'organization'): boolean => TRACKER_PROFILES[provider].fields.some((f) => f.key === key && f.required);
  return {
    name: str(a.name, 'board name', 100),
    provider,
    organization: required('organization') ? str(a.organization, 'organization', 200) : String(a.organization ?? '').slice(0, 200),
    project: str(a.project, 'project', 200),
    team: String(a.team ?? '').slice(0, 200),
    areaPath: a.areaPath ?? '',
    workItemTypes: (a.workItemTypes ?? []).map(String).filter(Boolean),
    stateAfterPullRequest: a.stateAfterPullRequest || (provider === 'azure-devops' ? 'Resolved' : ''),
    signOff: signOffList(a.signOff),
  };
}

export function normalizeRepo(r: Partial<RepoConfig>): RepoConfig {
  const url = str(r.url, 'repository URL', 500);
  if (!/^https:\/\//i.test(url)) {
    throw badRequest('Repository URLs must use https');
  }
  return { name: str(r.name, 'repository name', 100), url };
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function validateServer(input: McpServerConfig): McpServerConfig {
  if (!NAME_RE.test(input.name ?? '')) {
    throw badRequest('Name must be lowercase letters, digits, - or _ (max 48).');
  }
  if (!['stdio', 'http', 'sse'].includes(input.transport)) {
    throw badRequest('Transport must be stdio, http or sse.');
  }
  if (input.transport === 'stdio' && !input.command?.trim()) {
    throw badRequest('Command is required for stdio servers.');
  }
  if (input.transport !== 'stdio') {
    try {
      const u = new URL(input.url ?? '');
      if (!['http:', 'https:'].includes(u.protocol)) {
        throw new Error();
      }
    } catch {
      throw badRequest('A valid http(s) URL is required for remote servers.');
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

export function validEngineSettings(e: EngineSettings): EngineSettings {
  const apis: ApiConnection[] = (Array.isArray(e.apis) ? e.apis : []).map((c) => {
    const id = str(c.id, 'connection id', 40);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw badRequest('Connection ids use lowercase letters, digits and dashes.');
    }
    if (!(c.preset in API_PRESETS)) {
      throw badRequest(`Unknown preset ${String(c.preset).slice(0, 40)}`);
    }
    const endpoint = str(c.endpoint, 'endpoint', 500);
    if (!/^https?:\/\//i.test(endpoint)) {
      throw badRequest('Endpoints must be http(s) URLs.');
    }
    return { id, name: str(c.name, 'connection name', 100), preset: c.preset, endpoint, model: String(c.model ?? '').slice(0, 200), authHeader: ['bearer', 'api-key', 'none'].includes(c.authHeader) ? c.authHeader : 'bearer', enabled: c.enabled !== false };
  });
  if (new Set(apis.map((c) => c.id)).size !== apis.length) {
    throw badRequest('Connection ids must be unique.');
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
  const next: EngineSettings = { default: e.default, acp, apis };
  const known = [...Object.keys(ACP_AGENTS).filter((id) => agentEnabled(next, id as AcpAgentId)), ...apis.filter(apiEnabled).map((c) => `api:${c.id}`)];
  if (!known.includes(e.default)) {
    throw badRequest('The default engine must be an enabled engine.');
  }

  const coder = e.coder && agentEnabled(next, e.coder) ? e.coder : undefined;

  return { default: e.default, coder, copilotModel: e.copilotModel || undefined, acp, apis };
}
