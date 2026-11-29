import path from 'node:path';
import { parseJsonc, slug } from '../util.js';
import { isSecretKey } from './store.js';
import type { EnvTag, McpServerConfig } from './types.js';

interface RawServer {
  type?: string;
  command?: string;
  args?: unknown[];
  env?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, unknown>;
  disabled?: boolean;
}

export interface ImportResult {
  servers: McpServerConfig[];
  warnings: string[];
}

export const EXPORT_FORMAT = 'orrery/mcp-servers';

/** The servers as a file to share: secret values are left out, references like ${env:X} are kept. */
export function exportMcpConfig(servers: McpServerConfig[]): { format: string; version: number; exportedAt: string; servers: McpServerConfig[] } {
  const blank = (rec: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, isSecretKey(k) && !v.startsWith('${') ? '' : v]));

  return {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    servers: servers.map((s) => ({ ...s, env: blank(s.env), headers: blank(s.headers) })),
  };
}

function importExport(servers: unknown): ImportResult {
  if (!Array.isArray(servers)) {
    throw new Error('"servers" must be a list');
  }
  const warnings: string[] = [];
  const list = (servers as Partial<McpServerConfig>[]).map((s) => {
    const cfg = { ...base(String(s.name ?? ''), s.envTag ?? 'none'), ...s, env: str(s.env), headers: str(s.headers) } as McpServerConfig;
    const missing = [...Object.entries(cfg.env), ...Object.entries(cfg.headers)].filter(([k, v]) => isSecretKey(k) && !v).map(([k]) => k);
    if (missing.length) {
      warnings.push(`${cfg.name}: fill in ${missing.join(', ')} on the MCP Servers page (secrets are not exported).`);
    }

    return cfg;
  });

  return { servers: list, warnings };
}

export function guessEnvTag(name: string): EnvTag {
  const n = name.toLowerCase();
  if (/(^|[-_ ])(prd|prod|production)($|[-_ ])/.test(n)) {
    return 'prd';
  }
  if (/(^|[-_ ])(stg|stage|staging)($|[-_ ])/.test(n)) {
    return 'stg';
  }
  if (/(^|[-_ ])(dev|develop)($|[-_ ])/.test(n)) {
    return 'dev';
  }
  if (/(^|[-_ ])local($|[-_ ])/.test(n)) {
    return 'local';
  }
  return 'none';
}

const NODE_TOOLS = new Set(['npx', 'npm', 'node', 'uvx', 'uv', 'python', 'python3', 'docker']);

/** Windows-only executable paths become their portable name (npx, node, uvx, ...) when possible. */
function portableCommand(command: string): { command: string; portable: boolean } {
  const base = path.win32
    .basename(command)
    .toLowerCase()
    .replace(/\.(cmd|exe|bat|ps1)$/, '');
  if (NODE_TOOLS.has(base)) {
    return { command: base === 'python' ? 'python3' : base, portable: true };
  }
  const windowsPath = /^[a-z]:[\\/]/i.test(command) || command.includes('\\');
  return { command, portable: !windowsPath };
}

function str(rec: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rec ?? {})
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );
}

/** ${input:x} can only be answered interactively in VS Code: blank it and ask the user to fill it in. */
function stripInputs(rec: Record<string, string>, name: string, warnings: string[]): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rec).map(([k, v]) => {
      if (/\$\{input:[^}]+\}/.test(v)) {
        warnings.push(`${name}: "${k}" used a VS Code input prompt; fill it in on the MCP Servers page.`);
        return [k, v.replace(/\$\{input:[^}]+\}/g, '')];
      }
      return [k, v];
    }),
  );
}

function base(name: string, envTag: EnvTag): Omit<McpServerConfig, 'transport'> {
  return { name, envTag, env: {}, headers: {}, readOnly: false, toolAllow: [], toolDeny: [], oauth: false, enabled: true };
}

function convert(rawName: string, raw: RawServer, warnings: string[]): McpServerConfig {
  const name = slug(rawName);
  const envTag = guessEnvTag(rawName);
  const args = (raw.args ?? []).map(String);
  const joined = `${raw.command ?? ''} ${args.join(' ')}`;
  const env = stripInputs(str(raw.env), name, warnings);

  if (/azure_postgresql_mcp|postgres(ql)?[-_]?mcp/i.test(joined)) {
    const pg = Object.fromEntries(Object.entries(env).filter(([k]) => /^(PG|AZURE_USE_AAD)/.test(k)));
    return {
      ...base(name, envTag),
      title: `PostgreSQL ${rawName}`,
      catalogId: 'postgres',
      transport: 'stdio',
      command: 'node',
      args: ['${builtin:postgres}'],
      env: { AZURE_USE_AAD: 'true', ...pg, PG_READONLY: 'true' },
      readOnly: true,
    };
  }
  if (/mssql/i.test(joined) || (/^mssql/i.test(rawName) && env.MSSQL_SERVER)) {
    return {
      ...base(name, envTag),
      title: `SQL Server ${rawName}`,
      catalogId: 'mssql',
      transport: 'stdio',
      command: 'node',
      args: ['${builtin:mssql}'],
      env: {
        MSSQL_SERVER: env.MSSQL_SERVER ?? '',
        MSSQL_DATABASE: env.MSSQL_DATABASE ?? 'master',
        MSSQL_AUTH: 'windows',
        MSSQL_DOMAIN: '${signin:windows.domain}',
        MSSQL_READONLY: 'true',
      },
      readOnly: true,
    };
  }
  if (raw.url) {
    const headers = stripInputs(str(raw.headers), name, warnings);
    const url = raw.url;
    const isGithub = /api\.githubcopilot\.com|api\.github\.com/i.test(url);
    const hasAuth = Object.keys(headers).some((h) => h.toLowerCase() === 'authorization');
    return {
      ...base(name, envTag),
      title: rawName,
      transport: raw.type === 'sse' ? 'sse' : 'http',
      url,
      headers,
      oauth: !hasAuth && !isGithub,
      useGithubAuth: isGithub && !hasAuth,
      catalogId: isGithub ? 'github' : /atlassian/i.test(url) ? 'atlassian' : /datadoghq/i.test(url) ? 'datadog' : undefined,
    };
  }
  if (!raw.command) {
    throw new Error('neither "command" nor "url" is set');
  }
  const { command, portable } = portableCommand(raw.command);
  if (!portable) {
    warnings.push(`${name}: command "${raw.command}" is a Windows path; edit it to a command available in the container.`);
  }
  const winArgs = args.filter((a) => /^[a-z]:[\\/]/i.test(a));
  if (winArgs.length > 0) {
    warnings.push(`${name}: argument "${winArgs[0]}" is a Windows path; edit it on the MCP Servers page.`);
  }
  if (/@modelcontextprotocol\/server-memory/.test(joined) && !env.MEMORY_FILE_PATH?.startsWith('/')) {
    env.MEMORY_FILE_PATH = '${data}/memory.json';
  }
  if (/@azure-devops\/mcp/.test(joined) && !args.some((a) => a.startsWith('--authentication') || a === '-a')) {
    // Interactive (browser) auth cannot open a browser in the container; reuse the az sign-in.
    args.push('--authentication', 'azcli');
  }
  if (/@playwright\/mcp/.test(joined)) {
    // The image ships @playwright/mcp with a matching Chromium; npx would fetch another version.
    const extra = args.filter(
      (a, i) =>
        a !== '-y' && !a.startsWith('@playwright/mcp') && !['--headless', '--isolated', '--no-sandbox', '--browser'].includes(a) && args[i - 1] !== '--browser',
    );
    return {
      ...base(name, envTag),
      title: rawName,
      catalogId: 'playwright',
      transport: 'stdio',
      command: 'playwright-mcp',
      args: [...extra, '--browser', 'chromium', '--headless', '--isolated', '--no-sandbox'],
      env,
    };
  }
  return {
    ...base(name, envTag),
    title: rawName,
    transport: 'stdio',
    command,
    args,
    env,
    enabled: portable && winArgs.length === 0 && raw.disabled !== true,
    catalogId: /@azure-devops\/mcp/.test(joined) ? 'azure-devops' : /@azure\/mcp/.test(joined) ? 'azure' : undefined,
  };
}

/** Imports a Copilot CLI mcp-config.json ("mcpServers"), a VS Code mcp.json ("servers") or a Orrery export. */
export function importMcpConfig(text: string): ImportResult {
  const result: ImportResult = { servers: [], warnings: [] };
  const json = parseJsonc(text) as { format?: string; mcpServers?: Record<string, RawServer>; servers?: Record<string, RawServer> | McpServerConfig[] };
  if (json.format === EXPORT_FORMAT) {
    return importExport(json.servers);
  }
  const servers = (Array.isArray(json.servers) ? undefined : json.servers) ?? json.mcpServers ?? {};
  const seen = new Set<string>();
  for (const [name, raw] of Object.entries(servers)) {
    try {
      const cfg = convert(name, raw, result.warnings);
      let unique = cfg.name;
      for (let i = 2; seen.has(unique); i++) {
        unique = `${cfg.name}-${i}`;
      }
      seen.add(unique);
      result.servers.push({ ...cfg, name: unique });
    } catch (e) {
      result.warnings.push(`${name}: skipped (${(e as Error).message})`);
    }
  }
  return result;
}
