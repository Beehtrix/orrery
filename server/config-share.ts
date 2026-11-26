import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { Cron } from 'croner';
import type { FastifyInstance } from 'fastify';
import { type Automation, scheduler, validateAutomation } from './automations.js';
import { config } from './config.js';
import { dependabot, type DependabotConfig } from './dependabot/service.js';
import type { DeployConfig } from './deploy/ado.js';
import { checkTeamsWebhook, deployments, normalizeDeployConfig } from './deploy/service.js';
import { flows, normalizeTemplate } from './flows/service.js';
import type { FlowTemplate, TemplateStep } from './flows/types.js';
import { repoReadError } from './git.js';
import { listGithubOrgs } from './github.js';
import { agentNames, libraryPath, listLibrary, readLibraryFile, writeLibraryFile } from './library.js';
import { hasOAuthTokens } from './mcp/oauth.js';
import { isSecretKey, mcpStore } from './mcp/store.js';
import type { McpServerConfig } from './mcp/types.js';
import { signInProblem, upstream } from './mcp/upstream.js';
import { validateInstructions } from './monitoring/prompt.js';
import { type MonitoringConfig, monitoring, normalizeMonitoringConfig } from './monitoring/service.js';
import { normalizeServicesConfig, type ServicesConfig, servicesHealth } from './monitoring/services.js';
import { checkTotpSeed, listPortals, normalizePortals, savePortals, type VendorPortal } from './portals.js';
import { describeError, ManagementClient } from './rabbitmq/management.js';
import { rabbitmq } from './rabbitmq/service.js';
import { connectionPassword, listConnections, normalizeConnection } from './rabbitmq/store.js';
import type { RabbitConnection } from './rabbitmq/types.js';
import { normalizeReviewConfig, repoAccessError, reviews, type ReviewWatchConfig, teamMembers } from './reviews/service.js';
import { PERMISSION_LEVELS, type PermissionLevel } from './runs/permission.js';
import { type AcpAgentId, defaults, type EngineSettings, type RepoConfig, secrets, settings, type TrackerArea } from './settings.js';
import { githubToken } from './signin/signin.js';
import { ACP_AGENTS, acpApiKeySecret } from './engine/agents.js';
import { apiKeySecret } from './engine/openai.js';
import { TRACKER_LABELS, trackerFor } from './trackers/index.js';
import { errorMessage } from './util.js';
import { badRequest, normalizeRepo, validateArea, validateServer, validEngineSettings } from './validate.js';

export const CONFIG_FORMAT = 'orrery/config';
const MAX_ITEMS = 500;
const PROBE_MS = 45_000;
const CHECK_MS = 30_000;
const CHECK_CONCURRENCY = 4;
const MIN_PASSWORD = 8;

export type SectionId =
  | 'general'
  | 'ado'
  | 'repos'
  | 'library'
  | 'mcp'
  | 'rabbitmq'
  | 'portals'
  | 'monitoring'
  | 'deployments'
  | 'reviews'
  | 'dependabot'
  | 'automations'
  | 'flowTemplates';

export interface BundleItem {
  key: string;
  data: unknown;
  /** Secrets the exporting app had for this item; required again on import. */
  secretKeys?: string[];
}

interface Sealed {
  kdf: 'scrypt';
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

export interface ConfigBundle {
  format: typeof CONFIG_FORMAT;
  version: 1;
  exportedAt: string;
  appVersion: string;
  sections: Partial<Record<SectionId, BundleItem[]>>;
  /** Secret values per `section/key`, encrypted with the export password. */
  secrets?: Sealed;
}

/** Secret values per `section/key`, then per secret name. */
export type SecretValues = Record<string, Record<string, string>>;

export type Level = 'ok' | 'info' | 'warning' | 'error';

export interface Note {
  level: Exclude<Level, 'ok'>;
  text: string;
}

export interface NeedView {
  name: string;
  label: string;
  required: boolean;
  /** Where the value comes from: typed in the import dialog, the file, the secret this app already holds, or nowhere. */
  source: 'provided' | 'file' | 'stored' | 'missing';
}

export interface ItemCheck {
  key: string;
  label: string;
  detail?: string;
  exists: boolean;
  status: Level;
  notes: Note[];
  needs: NeedView[];
}

export interface SectionCheck {
  id: SectionId;
  label: string;
  description: string;
  single: boolean;
  status: Level;
  items: ItemCheck[];
}

export interface Validation {
  exportedAt: string;
  appVersion: string;
  secrets: 'none' | 'locked' | 'unlocked';
  ignored: string[];
  sections: SectionCheck[];
}

interface Need {
  name: string;
  label: string;
  required?: boolean;
}

interface Ctx {
  live: boolean;
  /** Names coming in with the same import, for references between sections. */
  incoming: { mcp: Set<string>; repos: Set<string>; areas: Set<string>; agents: Set<string>; datadog: boolean };
}

interface Section<T> {
  id: SectionId;
  label: string;
  description: string;
  /** One item that replaces the current values, rather than a list merged by key. */
  single?: boolean;
  exportItems(): { key: string; data: unknown; secrets?: Record<string, string> }[];
  parse(data: unknown, key: string): T;
  labelOf(t: T, key: string): string;
  detailOf?(t: T): string | undefined;
  exists(t: T, key: string): boolean;
  needs?(t: T, key: string): Need[];
  stored?(t: T, key: string, name: string): boolean;
  check(t: T, s: Record<string, string>, ctx: Ctx, key: string): Promise<Note[]> | Note[];
  apply(t: T, s: Record<string, string>, key: string): Promise<void> | void;
}

const info = (text: string): Note => ({ level: 'info', text });
const warning = (text: string): Note => ({ level: 'warning', text });
const error = (text: string): Note => ({ level: 'error', text });
const NETWORK = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timed out|Could not resolve host|Connection timed out|Failed to connect/i;
/** A failure to reach the host (VPN, tunnel not started) does not block the import; a refused sign-in or a missing resource does. */
const failure = (what: string, message: string): Note =>
  NETWORK.test(message) ? warning(`Not reachable from here right now (VPN or tunnel?): ${message}. Imported without this check.`) : error(`${what}: ${message}`);
const nonEmpty = (rec: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(rec).filter((e): e is [string, string] => !!e[1]));
const obj = (data: unknown, what: string): Record<string, unknown> => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${what} must be an object.`);
  }
  return data as Record<string, unknown>;
};

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]);
}

// ---------- sections ----------

interface General {
  engine: EngineSettings;
  permissionLevel: PermissionLevel;
  maxReviewCycles: number;
  burndownBackground: boolean;
  branchPrefix: string;
}

const general: Section<General> = {
  id: 'general',
  label: 'General',
  description: 'AI engines and models, permission level, review cycles, branch prefix.',
  single: true,
  exportItems: () => {
    const engine = settings.get<EngineSettings>('engine', defaults.engine);
    return [
      {
        key: 'general',
        data: {
          engine,
          permissionLevel: settings.get<PermissionLevel>('agents.permissionLevel', 'balanced'),
          maxReviewCycles: settings.get<number>('agents.maxReviewCycles', 1),
          burndownBackground: settings.get<boolean>('ui.burndownBackground', true),
          branchPrefix: settings.get<string>('git.branchPrefix', ''),
        } satisfies General,
        secrets: nonEmpty({
          ...Object.fromEntries((engine.apis ?? []).map((c) => [`api:${c.id}`, secrets.get(apiKeySecret(c.id))])),
          ...Object.fromEntries(Object.keys(ACP_AGENTS).map((id) => [`acp:${id}`, secrets.get(acpApiKeySecret(id as AcpAgentId))])),
        }),
      },
    ];
  },
  parse(data) {
    const d = obj(data, 'General');
    const level = String(d.permissionLevel ?? 'balanced') as PermissionLevel;
    if (!PERMISSION_LEVELS.includes(level)) {
      throw new Error('Unknown permission level.');
    }
    return {
      engine: validEngineSettings(obj(d.engine ?? {}, 'engine') as unknown as EngineSettings),
      permissionLevel: level,
      maxReviewCycles: Math.max(0, Math.min(5, Number(d.maxReviewCycles) || 0)),
      burndownBackground: d.burndownBackground !== false,
      branchPrefix: String(d.branchPrefix ?? '').replace(/[^\w./-]/g, ''),
    };
  },
  labelOf: () => 'General settings',
  detailOf: (t) => `engine ${t.engine.default}${t.engine.copilotModel ? ` (${t.engine.copilotModel})` : ''}, permission level ${t.permissionLevel}`,
  exists: () => true,
  needs: (t) => [
    ...(t.engine.apis ?? []).filter((c) => c.authHeader !== 'none').map((c) => ({ name: `api:${c.id}`, label: `API key of ${c.name}`, required: t.engine.default === `api:${c.id}` })),
    ...Object.entries(t.engine.acp ?? {})
      .filter(([id, a]) => a?.enabled && ACP_AGENTS[id as AcpAgentId].apiKeyEnv.length)
      .map(([id]) => ({ name: `acp:${id}`, label: `${ACP_AGENTS[id as AcpAgentId].label} API key (optional with its own sign-in)` })),
  ],
  stored: (_t, _key, name) => secrets.has(name.startsWith('api:') ? apiKeySecret(name.slice(4)) : acpApiKeySecret(name.slice(4) as AcpAgentId)),
  check(t) {
    const notes = [info('Replaces your engines, models, permission level, review cycles and branch prefix.')];
    if (t.engine.default === 'copilot' && !githubToken()) {
      notes.push(warning('Sign in to GitHub in Settings > Accounts: agents run with GitHub Copilot.'));
    }
    if (t.permissionLevel === 'autonomous') {
      notes.push(warning('Autonomous permission level: agents never ask, risky commands are denied and data changes on shared environments are not confirmed.'));
    }
    return notes;
  },
  apply(t, s) {
    settings.set('engine', t.engine);
    settings.set('agents.permissionLevel', t.permissionLevel);
    settings.set('agents.maxReviewCycles', t.maxReviewCycles);
    settings.set('ui.burndownBackground', t.burndownBackground);
    settings.set('git.branchPrefix', t.branchPrefix);
    for (const [name, value] of Object.entries(s)) {
      if (name.startsWith('api:')) {
        secrets.set(apiKeySecret(name.slice(4)), value);
      } else if (name.startsWith('acp:') && name.slice(4) in ACP_AGENTS) {
        secrets.set(acpApiKeySecret(name.slice(4) as AcpAgentId), value);
      }
    }
  },
};

const areasNow = (): TrackerArea[] => settings.get<TrackerArea[]>('tracker.areas', defaults.areas);

const ado: Section<TrackerArea> = {
  id: 'ado',
  label: 'Work tracking boards',
  description: 'Tracker, organization, project, team, work item types and sign-off people of each board.',
  exportItems: () => areasNow().map((a) => ({ key: a.name, data: a })),
  parse: (data, key) => validateArea({ ...(obj(data, 'Board') as Partial<TrackerArea>), name: key }),
  labelOf: (a) => a.name,
  detailOf: (a) => `${TRACKER_LABELS[a.provider]} · ${[a.organization, a.project, a.team].filter(Boolean).join('/')}`,
  exists: (a) => areasNow().some((x) => x.name === a.name),
  async check(a, _s, ctx) {
    if (!ctx.live) {
      return [];
    }
    try {
      const me = await withTimeout(trackerFor(a).me(), CHECK_MS, TRACKER_LABELS[a.provider]);
      return [info(`Readable with your sign-in${me?.name ? ` as ${me.name}` : ''}.`)];
    } catch (e) {
      return [error(`Cannot read ${a.organization || a.project} with your sign-in: ${errorMessage(e)}. Sign in (Settings > Accounts) or set a token (Settings > Work tracking).`)];
    }
  },
  apply(a) {
    settings.set('tracker.areas', [...areasNow().filter((x) => x.name !== a.name), a]);
    if (!settings.get<string>('tracker.activeArea', '')) {
      settings.set('tracker.activeArea', a.name);
    }
  },
};

const reposNow = (): RepoConfig[] => settings.get<RepoConfig[]>('repos', defaults.repos);

const repos: Section<RepoConfig> = {
  id: 'repos',
  label: 'Repositories',
  description: 'Repositories agents may clone and work on.',
  exportItems: () => reposNow().map((r) => ({ key: r.name, data: r })),
  parse: (data, key) => normalizeRepo({ ...(obj(data, 'Repository') as Partial<RepoConfig>), name: key }),
  labelOf: (r) => r.name,
  detailOf: (r) => r.url,
  exists: (r) => reposNow().some((x) => x.name === r.name),
  async check(r, _s, ctx) {
    if (!ctx.live) {
      return [];
    }
    const problem = await repoReadError(r.url);
    return problem ? [failure('Cannot read it with your sign-ins', problem)] : [info('Readable with your sign-ins.')];
  },
  apply(r) {
    settings.set('repos', [...reposNow().filter((x) => x.name !== r.name), r]);
  },
};

const MAX_LIBRARY_FILE = 500_000;

const library: Section<{ content: string }> = {
  id: 'library',
  label: 'Agents & skills',
  description: 'Agent and skill files used by every run.',
  exportItems: () => listLibrary().map((f) => ({ key: f.path, data: { content: readLibraryFile(f.path) } })),
  parse(data, key) {
    libraryPath(key);
    const content = obj(data, 'File').content;
    if (typeof content !== 'string' || content.length > MAX_LIBRARY_FILE) {
      throw new Error('The file content is missing or too large.');
    }
    return { content };
  },
  labelOf: (_t, key) => key,
  exists: (_t, key) => listLibrary().some((f) => f.path === key),
  check(t, _s, _ctx, key) {
    if (!listLibrary().some((f) => f.path === key)) {
      return [];
    }
    return readLibraryFile(key) === t.content ? [info('Same as yours.')] : [warning('Replaces your version of this file.')];
  },
  apply: (t, _s, key) => writeLibraryFile(key, t.content),
};

const BUILTIN = /^\$\{builtin:[\w-]+\}$/;
const isBuiltin = (c: McpServerConfig): boolean => c.transport === 'stdio' && c.command === 'node' && BUILTIN.test(c.args?.[0] ?? '');
const secretEntries = (c: McpServerConfig): [string, string][] => [
  ...Object.entries(c.env).filter(([k]) => isSecretKey(k)).map(([k, v]): [string, string] => [`env.${k}`, v]),
  ...Object.entries(c.headers).filter(([k]) => isSecretKey(k)).map(([k, v]): [string, string] => [`headers.${k}`, v]),
];
const isReference = (v: string): boolean => v.startsWith('${');

/** The config with secret values from `s` (typed, from the file, or the ones stored for a server of the same name). */
function withSecrets(c: McpServerConfig, s: Record<string, string>): McpServerConfig {
  const existing = mcpStore.get(c.name);
  const fill = (rec: Record<string, string>, prefix: 'env' | 'headers'): Record<string, string> =>
    Object.fromEntries(
      Object.entries(rec).map(([k, v]) => {
        if (!isSecretKey(k) || (v && isReference(v))) {
          return [k, v];
        }
        return [k, s[`${prefix}.${k}`] || v || existing?.[prefix][k] || ''];
      }),
    );
  return { ...c, env: fill(c.env, 'env'), headers: fill(c.headers, 'headers') };
}

const mcp: Section<McpServerConfig> = {
  id: 'mcp',
  label: 'MCP servers',
  description: 'Servers agents use, with their policy (read-only, environment, tools).',
  exportItems: () =>
    mcpStore.list().map((c) => {
      const values = Object.fromEntries(secretEntries(c).filter(([, v]) => v && !isReference(v)));
      const blank = (rec: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, isSecretKey(k) && !isReference(v) ? '' : v]));
      return { key: c.name, data: { ...c, env: blank(c.env), headers: blank(c.headers) }, secrets: values };
    }),
  parse: (data, key) => validateServer({ ...(obj(data, 'Server') as unknown as McpServerConfig), name: key }),
  labelOf: (c) => c.title || c.name,
  detailOf: (c) => `${c.name} · ${c.transport === 'stdio' ? [c.command, ...(c.args ?? [])].join(' ') : c.url}${c.envTag !== 'none' ? ` · ${c.envTag}` : ''}${c.readOnly ? ' · read-only' : ''}`,
  exists: (c) => !!mcpStore.get(c.name),
  needs: (c) => secretEntries(c).filter(([, v]) => !v || !isReference(v)).map(([name]) => ({ name, label: name.replace(/^(env|headers)\./, '') })),
  stored: (c, _key, name) => {
    const [prefix, k] = name.split(/\.(.+)/) as ['env' | 'headers', string];
    return !!mcpStore.get(c.name)?.[prefix]?.[k];
  },
  async check(c, s, ctx) {
    const notes: Note[] = [];
    const full = withSecrets(c, s);
    if (isBuiltin(c)) {
      notes.push(info('Built-in server of Orrery.'));
    } else if (c.transport === 'stdio') {
      notes.push(warning(`Starts \`${[c.command, ...(c.args ?? [])].join(' ')}\` in the container: check you trust it.`));
    }
    if ((c.envTag === 'stg' || c.envTag === 'prd') && !c.readOnly) {
      notes.push(warning(`Not read-only on ${c.envTag}: agents can change data there (with your approval).`));
    }
    const signIn = signInProblem(full);
    if (signIn) {
      notes.push(error(signIn));
    }
    if (!c.enabled) {
      notes.push(info('Disabled in the file: imported disabled and not tested.'));
      return notes;
    }
    if (c.oauth) {
      notes.push(hasOAuthTokens(c.name) ? info('Uses the browser sign-in this app already has for it.') : warning('Sign in to it from the MCP servers page after the import.'));
      return notes;
    }
    const missing = secretEntries(full).some(([, v]) => !v);
    if (!ctx.live || signIn || missing) {
      return notes;
    }
    try {
      const { tools } = await upstream.probe(full, (c.timeoutSec ?? 0) * 1000 || PROBE_MS);
      notes.push(info(`Connected: ${tools} tool${tools === 1 ? '' : 's'}.`));
    } catch (e) {
      notes.push(failure('Cannot connect', errorMessage(e)));
    }
    return notes;
  },
  apply: (c, s) => upstream.upsert(withSecrets(c, s)),
};

const rabbitByName = (name: string): RabbitConnection | undefined => listConnections().find((c) => c.name === name);
type RabbitInput = Omit<RabbitConnection, 'id'>;

const rabbit: Section<RabbitInput> = {
  id: 'rabbitmq',
  label: 'RabbitMQ connections',
  description: 'Brokers to tap queues and publish messages, with their port-forward commands.',
  exportItems: () => listConnections().map(({ id, ...c }) => ({ key: c.name, data: c, secrets: nonEmpty({ password: connectionPassword(id) }) })),
  parse: (data, key) => normalizeConnection({ ...(obj(data, 'Connection') as Partial<RabbitConnection>), name: key }),
  labelOf: (c) => c.name,
  detailOf: (c) => `${c.username}@${c.host}:${c.mgmtPort}${c.forward.enabled ? ' · port-forward' : ''}`,
  exists: (c) => !!rabbitByName(c.name),
  needs: () => [{ name: 'password', label: 'Password', required: true }],
  stored: (c) => {
    const existing = rabbitByName(c.name);
    return !!existing && !!connectionPassword(existing.id);
  },
  async check(c, s, ctx) {
    const notes: Note[] = [];
    if (c.forward.enabled) {
      notes.push(warning(`Runs these commands in the container when you start it:\n${c.forward.commands}`));
      notes.push(info('Tested when you start it (it needs the port-forward).'));
      return notes;
    }
    const existing = rabbitByName(c.name);
    const password = s.password || (existing ? connectionPassword(existing.id) : undefined);
    if (!ctx.live || !password) {
      return notes;
    }
    try {
      const o = await withTimeout(new ManagementClient(c, password).overview(), CHECK_MS, 'RabbitMQ');
      notes.push(info(`Signed in to RabbitMQ${o.rabbitmq_version ? ` ${o.rabbitmq_version}` : ''}.`));
    } catch (e) {
      notes.push(failure('Cannot sign in', describeError(e)));
    }
    return notes;
  },
  async apply(c, s) {
    const existing = rabbitByName(c.name);
    await rabbitmq.save({ ...c, password: s.password || undefined }, existing?.id);
  },
};

const portalId = (name: string): string | undefined => listPortals().find((p) => p.name === name)?.id;

const portals: Section<VendorPortal> = {
  id: 'portals',
  label: 'Test portals',
  description: 'Vendor portals the tester signs in to.',
  exportItems: () =>
    listPortals().map((p) => ({ key: p.name, data: p, secrets: nonEmpty({ password: secrets.get(`portal.${p.id}.password`), totp: secrets.get(`portal.${p.id}.totp`) }) })),
  parse: (data, key) => normalizePortals([{ ...(obj(data, 'Portal') as Partial<VendorPortal>), name: key }])[0],
  labelOf: (p) => p.name,
  detailOf: (p) => `${p.url}${p.username ? ` · ${p.username}` : ''}`,
  exists: (p) => !!portalId(p.name),
  needs: () => [
    { name: 'password', label: 'Password' },
    { name: 'totp', label: 'Authenticator key (base32)' },
  ],
  stored: (p, _key, name) => {
    const id = portalId(p.name);
    return !!id && secrets.has(`portal.${id}.${name}`);
  },
  check(p, s) {
    try {
      checkTotpSeed(p.name, s.totp?.replace(/\s+/g, '').toUpperCase());
    } catch (e) {
      return [error(errorMessage(e))];
    }
    const id = portalId(p.name);
    return s.password || (id && secrets.has(`portal.${id}.password`)) ? [] : [warning('No password: the tester cannot sign in until you add it in Settings > Test portals.')];
  },
  apply(p, s) {
    const others = listPortals().filter((x) => x.name !== p.name);
    savePortals([...others, { ...p, id: portalId(p.name) ?? p.id, password: s.password || undefined, totpSecret: s.totp || undefined }]);
    upstream.restartCatalog('playwright');
  },
};

const mcpKnown = (name: string, ctx: Ctx): boolean => !!upstream.config(name) || ctx.incoming.mcp.has(name);

interface MonitoringData {
  config: MonitoringConfig | null;
  instructions: string | null;
  services: ServicesConfig | null;
}

const isDatadog = (c: McpServerConfig | undefined): boolean => !!c && (c.catalogId === 'datadog' || /datadoghq/i.test(c.url ?? ''));

const monitoringSection: Section<MonitoringData> = {
  id: 'monitoring',
  label: 'Monitoring',
  description: 'Daily check: services, environments, schedule, GitHub organizations, Snyk, instructions and the Services view.',
  single: true,
  exportItems: () => {
    const data: MonitoringData = {
      config: monitoring.config() ?? null,
      instructions: settings.get<string | null>('monitoring.instructions', null),
      services: servicesHealth.config() ?? null,
    };
    return data.config || data.instructions || data.services ? [{ key: 'monitoring', data }] : [];
  },
  parse(data) {
    const d = obj(data, 'Monitoring');
    const instructions = typeof d.instructions === 'string' ? d.instructions : null;
    if (instructions) {
      validateInstructions(instructions);
    }
    return {
      config: d.config ? normalizeMonitoringConfig(obj(d.config, 'Monitoring config') as Partial<MonitoringConfig>) : null,
      instructions,
      services: d.services ? normalizeServicesConfig(obj(d.services, 'Services view') as Partial<ServicesConfig>) : null,
    };
  },
  labelOf: () => 'Monitoring',
  detailOf: (m) => (m.config ? `${m.config.services.length} service(s) on ${m.config.envs.join(', ')}` : 'Services view only'),
  exists: () => !!monitoring.config(),
  async check(m, _s, ctx) {
    const notes: Note[] = [info('Replaces your monitoring configuration.')];
    if (!m.config) {
      return notes;
    }
    const datadog = upstream.names().some((n) => isDatadog(upstream.config(n))) || ctx.incoming.datadog;
    if (!datadog) {
      notes.push(warning('No Datadog MCP server: the daily check cannot run until you add one.'));
    }
    if (m.config.enabled && m.config.schedule.type !== 'manual') {
      notes.push(info('Runs on its schedule after the import.'));
    }
    if (ctx.live && m.config.githubOrgs.length) {
      try {
        const orgs = new Set((await withTimeout(listGithubOrgs(), CHECK_MS, 'GitHub')).map((o) => o.toLowerCase()));
        const missing = m.config.githubOrgs.filter((o) => !orgs.has(o.toLowerCase()));
        if (missing.length) {
          notes.push(warning(`Your GitHub account is not in ${missing.join(', ')}.`));
        }
      } catch (e) {
        notes.push(warning(`Cannot check the GitHub organizations: ${errorMessage(e)}`));
      }
    }
    return notes;
  },
  apply(m) {
    if (m.config) {
      monitoring.saveConfig(m.config);
    }
    if (m.instructions !== null) {
      monitoring.saveInstructions(m.instructions);
    }
    if (m.services) {
      servicesHealth.saveConfig(m.services);
    }
  },
};

interface DeployData {
  config: DeployConfig;
  repoComponents: Record<string, string>;
}

const deploySection: Section<DeployData> = {
  id: 'deployments',
  label: 'Deployments',
  description: 'Release pipelines, Argo CD and Datadog of each environment, the Teams announcement and the component of each repository.',
  single: true,
  exportItems: () => [
    {
      key: 'deployments',
      data: { config: deployments.config(), repoComponents: deployments.repoComponents() } satisfies DeployData,
      secrets: nonEmpty({ argocdTokenStg: secrets.get('deploy.argocdToken.stg'), argocdTokenPrd: secrets.get('deploy.argocdToken.prd'), teamsWebhook: secrets.get('deploy.teamsWebhook') }),
    },
  ],
  parse(data) {
    const d = obj(data, 'Deployments');
    const components = Object.fromEntries(Object.entries(obj(d.repoComponents ?? {}, 'repoComponents')).map(([k, v]) => [k.toLowerCase(), String(v)]));
    return { config: normalizeDeployConfig(obj(d.config ?? {}, 'Deploy config') as Partial<DeployConfig>, deployments.config()), repoComponents: components };
  },
  labelOf: () => 'Deployments',
  detailOf: (d) => `${d.config.organization}/${d.config.project}/${d.config.repository}`,
  exists: () => true,
  needs: () => [
    { name: 'argocdTokenStg', label: 'Argo CD token (staging)' },
    { name: 'argocdTokenPrd', label: 'Argo CD token (production)' },
    { name: 'teamsWebhook', label: 'Teams webhook URL' },
  ],
  stored: (_d, _key, name) => secrets.has({ argocdTokenStg: 'deploy.argocdToken.stg', argocdTokenPrd: 'deploy.argocdToken.prd', teamsWebhook: 'deploy.teamsWebhook' }[name] ?? ''),
  check(_d, s) {
    try {
      checkTeamsWebhook(s.teamsWebhook ?? '');
    } catch (e) {
      return [error(errorMessage(e))];
    }
    return [info('Replaces your deployment settings; repository components are merged.')];
  },
  apply(d, s) {
    deployments.saveConfig({
      ...d.config,
      argocdToken: { stg: s.argocdTokenStg || undefined, prd: s.argocdTokenPrd || undefined },
      teamsWebhook: s.teamsWebhook || undefined,
    });
    settings.set('deploy.repoComponents', { ...deployments.repoComponents(), ...d.repoComponents });
  },
};

const reviewSection: Section<ReviewWatchConfig> = {
  id: 'reviews',
  label: 'Team pull requests',
  description: 'Teams, authors and repositories whose pull requests you review.',
  single: true,
  exportItems: () => [{ key: 'reviews', data: reviews.config() }],
  parse: (data) => normalizeReviewConfig(obj(data, 'Team pull requests') as Partial<ReviewWatchConfig>),
  labelOf: () => 'Team pull requests',
  detailOf: (c) => `${c.teams.join(', ') || 'no team'} · ${c.authors.length || 'all'} author(s) · ${c.repos.length || 'all'} repositories`,
  exists: () => true,
  async check(c, _s, ctx) {
    const notes: Note[] = [info('Replaces your team pull request settings.')];
    if (!c.teams.length && !c.repos.length) {
      return notes;
    }
    if (!githubToken()) {
      return [...notes, error('Sign in to GitHub in Settings > Accounts first.')];
    }
    if (!ctx.live) {
      return notes;
    }
    for (const team of c.teams) {
      try {
        const members = await withTimeout(teamMembers([team]), CHECK_MS, 'GitHub');
        notes.push(info(`${team}: ${members.length} member(s).`));
      } catch (e) {
        notes.push(error(`${team}: not visible to your GitHub account (${errorMessage(e)}).`));
      }
    }
    for (const repo of c.repos) {
      const problem = await repoAccessError(repo);
      if (problem) {
        notes.push(error(`${repo}: not readable with your GitHub account (${problem}).`));
      }
    }
    return notes;
  },
  apply: (c) => void reviews.saveConfig(c),
};

const dependabotSection: Section<DependabotConfig> = {
  id: 'dependabot',
  label: 'Dependabot',
  description: 'Repositories, schedule and area of the Dependabot pull request check.',
  single: true,
  exportItems: () => [{ key: 'dependabot', data: dependabot.config() }],
  parse(data) {
    const d = obj(data, 'Dependabot') as Partial<DependabotConfig>;
    const cron = String(d.cron ?? '').trim() || '0 8 * * 1-5';
    try {
      new Cron(cron, { paused: true }).stop();
    } catch (e) {
      throw new Error(`Invalid cron expression: ${errorMessage(e)}`);
    }
    return { enabled: d.enabled !== false, repos: (Array.isArray(d.repos) ? d.repos : []).map(String).filter(Boolean), cron, area: d.area ? String(d.area) : undefined };
  },
  labelOf: () => 'Dependabot',
  detailOf: (d) => `${d.repos.length} repositor${d.repos.length === 1 ? 'y' : 'ies'}, ${d.cron}`,
  exists: () => true,
  check(d, _s, ctx) {
    const notes: Note[] = [info('Replaces your Dependabot settings.')];
    const unknown = d.repos.filter((r) => !reposNow().some((x) => x.name === r) && !ctx.incoming.repos.has(r));
    if (unknown.length) {
      notes.push(warning(`Not in your repositories, ignored: ${unknown.join(', ')}.`));
    }
    if (d.area && !areasNow().some((a) => a.name === d.area) && !ctx.incoming.areas.has(d.area)) {
      notes.push(warning(`No board named "${d.area}".`));
    }
    return notes;
  },
  apply: (d) => void dependabot.saveConfig(d),
};

type AutomationInput = Omit<Automation, 'id' | 'webhookUrl'>;
const automationByName = (name: string): Automation | undefined => scheduler.list().find((a) => a.name === name);

const automations: Section<AutomationInput> = {
  id: 'automations',
  label: 'Automations',
  description: 'Scheduled agents: instructions, servers, schedule and write policy. Imported paused.',
  exportItems: () =>
    scheduler.list().map(({ id: _id, webhookUrl, lastRunAt: _a, lastRunId: _b, lastStatus: _c, nextRunAt: _d, ...a }) => ({ key: a.name, data: a, secrets: nonEmpty({ webhookUrl }) })),
  parse(data, key) {
    const { id: _id, webhookUrl: _w, ...a } = validateAutomation({ ...(obj(data, 'Automation') as Partial<Automation>), name: key });
    return a;
  },
  labelOf: (a) => a.name,
  detailOf: (a) => `${a.trigger.type === 'cron' ? a.trigger.expr : a.trigger.type === 'interval' ? `every ${a.trigger.minutes} min` : 'manual'} · writes ${a.writePolicy}`,
  exists: (a) => !!automationByName(a.name),
  needs: () => [{ name: 'webhookUrl', label: 'Teams/Slack webhook URL' }],
  stored: (a) => !!automationByName(a.name)?.webhookUrl,
  check(a, _s, ctx) {
    const notes: Note[] = [];
    const missing = a.servers.filter((n) => !mcpKnown(n, ctx));
    if (missing.length) {
      notes.push(error(`Uses MCP servers you do not have: ${missing.join(', ')}. Import them too or add them first.`));
    }
    if (a.agent && !agentNames().includes(a.agent) && !ctx.incoming.agents.has(a.agent)) {
      notes.push(warning(`No agent named "${a.agent}".`));
    }
    if (a.writePolicy === 'allow') {
      notes.push(warning('Allowed to change data without asking.'));
    }
    if (a.enabled) {
      notes.push(info('Imported paused: turn it on in Automations.'));
    }
    return notes;
  },
  apply(a, s) {
    const existing = automationByName(a.name);
    scheduler.save({ ...a, id: existing?.id, enabled: existing?.enabled ?? false, webhookUrl: s.webhookUrl || existing?.webhookUrl });
  },
};

const FLOW_TEMPLATES_KEY = 'flows.templates';
const customTemplates = (): FlowTemplate[] => settings.get<FlowTemplate[]>(FLOW_TEMPLATES_KEY, []);

const flowTemplates: Section<{ name: string; steps: TemplateStep[] }> = {
  id: 'flowTemplates',
  label: 'Flow templates',
  description: 'Your own flow templates (the built-in ones are always there).',
  exportItems: () => customTemplates().map((t) => ({ key: t.name, data: { steps: t.steps } })),
  parse: (data, key) => normalizeTemplate({ ...(obj(data, 'Template') as { steps?: TemplateStep[] }), name: key }),
  labelOf: (t) => t.name,
  detailOf: (t) => t.steps.map((s) => s.kind).join(' → '),
  exists: (t) => customTemplates().some((x) => x.name === t.name),
  check: () => [],
  apply(t) {
    flows.saveTemplate({ id: customTemplates().find((x) => x.name === t.name)?.id, ...t });
  },
};

/** In apply order: what others refer to first. */
const SECTIONS: Section<never>[] = [
  general,
  ado,
  repos,
  library,
  mcp,
  rabbit,
  portals,
  monitoringSection,
  deploySection,
  reviewSection,
  dependabotSection,
  automations,
  flowTemplates,
] as unknown as Section<never>[];

const sectionOf = (id: string): Section<unknown> | undefined => SECTIONS.find((s) => s.id === id) as Section<unknown> | undefined;

// ---------- secrets ----------

function keyFrom(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

export function seal(values: SecretValues, password: string): Sealed {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(password, salt), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  return { kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function unseal(sealed: Sealed, password: string): SecretValues {
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(password, Buffer.from(sealed.salt, 'base64')), Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    const text = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(text) as SecretValues;
  } catch {
    throw badRequest('Wrong password for the secrets in this file (or the file was changed).');
  }
}

// ---------- export ----------

export function sectionsSummary(): { id: SectionId; label: string; description: string; count: number; single: boolean }[] {
  return SECTIONS.map((s) => ({ id: s.id, label: s.label, description: s.description, count: s.exportItems().length, single: !!s.single }));
}

export function exportConfig(options: { sections?: string[]; includeSecrets?: boolean; password?: string }): ConfigBundle {
  if (options.includeSecrets && (options.password ?? '').length < MIN_PASSWORD) {
    throw badRequest(`Choose a password of at least ${MIN_PASSWORD} characters to protect the secrets.`);
  }
  const wanted = options.sections?.length ? new Set(options.sections) : undefined;
  const sections: ConfigBundle['sections'] = {};
  const values: SecretValues = {};
  for (const s of SECTIONS) {
    if (wanted && !wanted.has(s.id)) {
      continue;
    }
    const items = s.exportItems();
    if (!items.length) {
      continue;
    }
    sections[s.id] = items.map((i) => {
      const kept = nonEmpty(i.secrets ?? {});
      if (options.includeSecrets && Object.keys(kept).length) {
        values[`${s.id}/${i.key}`] = kept;
      }
      return { key: i.key, data: i.data, ...(options.includeSecrets && Object.keys(kept).length ? { secretKeys: Object.keys(kept) } : {}) };
    });
  }
  return {
    format: CONFIG_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    appVersion: config.version,
    sections,
    ...(options.includeSecrets && Object.keys(values).length ? { secrets: seal(values, options.password!) } : {}),
  };
}

// ---------- validation and import ----------

export function readBundle(value: unknown): ConfigBundle {
  const b = value as Partial<ConfigBundle> | undefined;
  if (!b || typeof b !== 'object' || b.format !== CONFIG_FORMAT) {
    throw badRequest('This is not a Orrery configuration file.');
  }
  if (b.version !== 1) {
    throw badRequest(`Unsupported configuration file version ${String(b.version)}.`);
  }
  if (!b.sections || typeof b.sections !== 'object') {
    throw badRequest('The file has no sections.');
  }
  for (const [id, items] of Object.entries(b.sections)) {
    if (!Array.isArray(items) || items.length > MAX_ITEMS || items.some((i) => !i || typeof (i as BundleItem).key !== 'string' || !(i as BundleItem).key.trim())) {
      throw badRequest(`Section "${id}" is not a list of items with a key.`);
    }
  }
  return b as ConfigBundle;
}

const worst = (levels: Level[]): Level => (['error', 'warning', 'info', 'ok'] as const).find((l) => levels.includes(l)) ?? 'ok';

async function pool<T>(tasks: (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, tasks.length) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        out[i] = await tasks[i]();
      }
    }),
  );
  return out;
}

interface Prepared {
  section: Section<unknown>;
  key: string;
  parsed?: unknown;
  secrets: Record<string, string>;
  check: ItemCheck;
}

async function prepare(bundle: ConfigBundle, options: { password?: string; provided?: SecretValues; live: boolean }): Promise<{ validation: Validation; prepared: Prepared[] }> {
  let fileSecrets: SecretValues = {};
  let secretsState: Validation['secrets'] = 'none';
  if (bundle.secrets) {
    secretsState = 'locked';
    if (options.password) {
      fileSecrets = unseal(bundle.secrets, options.password);
      secretsState = 'unlocked';
    }
  }
  const ignored = Object.keys(bundle.sections).filter((id) => !sectionOf(id));
  const keysOf = (id: SectionId): Set<string> => new Set((bundle.sections[id] ?? []).map((i) => i.key));
  const ctx: Ctx = {
    live: options.live,
    incoming: {
      mcp: keysOf('mcp'),
      repos: keysOf('repos'),
      areas: keysOf('ado'),
      agents: new Set([...keysOf('library')].filter((k) => k.startsWith('agents/')).map((k) => k.replace(/^agents\//, '').replace(/\.agent\.md$|\.md$/, ''))),
      datadog: (bundle.sections.mcp ?? []).some((i) => isDatadog(i.data as McpServerConfig)),
    },
  };
  const prepared: Prepared[] = [];
  const tasks: (() => Promise<void>)[] = [];
  for (const section of SECTIONS as unknown as Section<unknown>[]) {
    for (const item of bundle.sections[section.id] ?? []) {
      const id = `${section.id}/${item.key}`;
      const provided = nonEmpty(options.provided?.[id] ?? {});
      const fromFile = nonEmpty(fileSecrets[id] ?? {});
      const values = { ...fromFile, ...provided };
      const p: Prepared = { section, key: item.key, secrets: values, check: { key: item.key, label: item.key, exists: false, status: 'ok', notes: [], needs: [] } };
      prepared.push(p);
      try {
        p.parsed = section.parse(item.data, item.key);
      } catch (e) {
        p.check.notes.push(error(errorMessage(e)));
        p.check.status = 'error';
        continue;
      }
      const t = p.parsed;
      p.check.label = section.labelOf(t, item.key);
      p.check.detail = section.detailOf?.(t);
      p.check.exists = section.exists(t, item.key);
      const required = new Set(item.secretKeys ?? []);
      p.check.needs = (section.needs?.(t, item.key) ?? []).map((n) => {
        const source: NeedView['source'] = provided[n.name] ? 'provided' : fromFile[n.name] ? 'file' : section.stored?.(t, item.key, n.name) ? 'stored' : 'missing';
        return { name: n.name, label: n.label, required: !!n.required || required.has(n.name), source };
      });
      const missing = p.check.needs.filter((n) => n.required && n.source === 'missing');
      if (missing.length) {
        p.check.notes.push(error(`Enter ${missing.map((n) => n.label).join(', ')}${bundle.secrets && secretsState === 'locked' ? ', or the file password' : ''}.`));
      }
      tasks.push(async () => {
        try {
          p.check.notes.push(...(await section.check(t, values, ctx, item.key)));
        } catch (e) {
          p.check.notes.push(error(errorMessage(e)));
        }
        p.check.status = worst(p.check.notes.map((n) => n.level));
      });
      p.check.status = worst(p.check.notes.map((n) => n.level));
    }
  }
  await pool(tasks, CHECK_CONCURRENCY);
  const sections: SectionCheck[] = SECTIONS.filter((s) => bundle.sections[s.id]?.length).map((s) => {
    const items = prepared.filter((p) => p.section.id === s.id).map((p) => p.check);
    return { id: s.id, label: s.label, description: s.description, single: !!s.single, status: worst(items.map((i) => i.status)), items };
  });
  return { validation: { exportedAt: bundle.exportedAt, appVersion: bundle.appVersion, secrets: secretsState, ignored, sections }, prepared };
}

export async function validateConfig(bundleValue: unknown, options: { password?: string; provided?: SecretValues; live?: boolean }): Promise<Validation> {
  return (await prepare(readBundle(bundleValue), { ...options, live: options.live !== false })).validation;
}

export interface ImportResult {
  applied: { section: SectionId; key: string; label: string }[];
  skipped: { section: SectionId; key: string; label: string; reason: string }[];
}

/** Imports the selected items that pass validation, in dependency order; items with errors are never applied. */
export async function importConfig(bundleValue: unknown, options: { password?: string; provided?: SecretValues; selection: Partial<Record<SectionId, string[]>> }): Promise<ImportResult> {
  const bundle = readBundle(bundleValue);
  const { prepared } = await prepare(bundle, { ...options, live: false });
  const result: ImportResult = { applied: [], skipped: [] };
  for (const p of prepared) {
    const chosen = options.selection[p.section.id]?.includes(p.key);
    if (!chosen) {
      continue;
    }
    const entry = { section: p.section.id, key: p.key, label: p.check.label };
    if (p.check.status === 'error') {
      result.skipped.push({ ...entry, reason: p.check.notes.filter((n) => n.level === 'error').map((n) => n.text).join(' ') });
      continue;
    }
    try {
      await p.section.apply(p.parsed, p.secrets, p.key);
      result.applied.push(entry);
    } catch (e) {
      result.skipped.push({ ...entry, reason: errorMessage(e) });
    }
  }
  return result;
}

const BODY_LIMIT = 25 * 1024 * 1024;

export function registerConfigShareRoutes(app: FastifyInstance): void {
  app.get('/api/config/sections', async () => sectionsSummary());

  app.post('/api/config/export', async (req) => exportConfig((req.body ?? {}) as { sections?: string[]; includeSecrets?: boolean; password?: string }));

  app.post('/api/config/validate', { bodyLimit: BODY_LIMIT }, async (req) => {
    const b = (req.body ?? {}) as { bundle?: unknown; password?: string; provided?: SecretValues; live?: boolean };
    return validateConfig(b.bundle, b);
  });

  app.post('/api/config/import', { bodyLimit: BODY_LIMIT }, async (req) => {
    const b = (req.body ?? {}) as { bundle?: unknown; password?: string; provided?: SecretValues; selection?: Partial<Record<SectionId, string[]>> };
    return importConfig(b.bundle, { ...b, selection: b.selection ?? {} });
  });
}
