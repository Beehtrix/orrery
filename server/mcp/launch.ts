import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { config, paths } from '../config.js';
import { portalSecretsFile } from '../portals.js';
import { githubToken, windowsIdentity } from '../signin/signin.js';
import { deriveToken } from '../vault.js';
import type { McpServerConfig } from './types.js';

/** Bearer token of the MCP servers the app itself serves under /internal/mcp/. */
export const internalMcpToken = (): string => deriveToken('internal-mcp');

/** Expands ${env:X}, ${userHome}, ${data}, ${builtin:name}, ${internal:...} and ${signin:...} placeholders at launch time. */
export function expand(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, expr: string) => {
    if (expr.startsWith('env:')) {
      return process.env[expr.slice(4)] ?? '';
    }
    if (expr === 'internal:url') {
      return config.internalUrl;
    }
    if (expr === 'internal:mcpToken') {
      return internalMcpToken();
    }
    if (expr === 'userHome') {
      return homedir();
    }
    if (expr === 'data') {
      return paths.data;
    }
    if (expr.startsWith('builtin:')) {
      return paths.builtin(expr.slice(8));
    }
    if (expr.startsWith('signin:windows.')) {
      const id = windowsIdentity();
      const field = expr.slice('signin:windows.'.length);
      return (id && field in id ? String((id as unknown as Record<string, unknown>)[field] ?? '') : '') || '';
    }
    if (expr === 'signin:github.token') {
      return githubToken() ?? '';
    }
    return match;
  });
}

export interface StdioLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export function stdioLaunch(cfg: McpServerConfig): StdioLaunch {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(cfg.env)) {
    env[k] = expand(v);
  }
  if (cfg.catalogId === 'playwright' && !env.PLAYWRIGHT_MCP_SECRETS_FILE && existsSync(portalSecretsFile())) {
    env.PLAYWRIGHT_MCP_SECRETS_FILE = portalSecretsFile();
  }
  // Built-in SQL Server MCP: "windows" is the domain account over NTLM (what Windows itself uses for these
  // cross-forest servers), "kerberos" uses the ticket from the Windows sign-in through ODBC.
  if (cfg.catalogId === 'mssql') {
    const auth = (env.MSSQL_AUTH ?? 'windows').toLowerCase();
    if (auth === 'kerberos') {
      return {
        command: process.env.MSSQL_KERBEROS_PYTHON ?? '/opt/mcp/mssql/bin/python',
        args: [process.env.MSSQL_KERBEROS_SERVER ?? '/opt/mcp/mssql/server.py'],
        env,
        cwd: config.inContainer ? paths.data : undefined,
      };
    }
    if (auth === 'windows' || auth === 'ntlm') {
      const id = windowsIdentity();
      env.MSSQL_AUTH = 'windows';
      env.MSSQL_USER ||= id?.user ?? '';
      env.MSSQL_PASSWORD ||= id?.password ?? '';
      env.MSSQL_DOMAIN ||= id?.domain ?? '';
    }
  }
  const command = cfg.command === 'node' ? process.execPath : expand(cfg.command ?? '');
  const args = (cfg.args ?? []).map(expand);
  // dnx queries every source of the imported NuGet.Config; the private Azure Artifacts feed fails without a token and aborts the launch.
  if (command === 'dnx' && args.length > 0 && !args.some((a) => /^(--source|-s|--add-source)(=|$)/.test(a))) {
    args.splice(1, 0, '--source', 'https://api.nuget.org/v3/index.json');
  }
  return { command, args, env, cwd: cfg.cwd ? expand(cfg.cwd) : config.inContainer ? paths.data : undefined };
}

export function remoteHeaders(cfg: McpServerConfig): Record<string, string> {
  const headers = Object.fromEntries(
    Object.entries(cfg.headers)
      .map(([k, v]) => [k, expand(v)])
      .filter(([, v]) => v !== ''),
  );
  const token = githubToken();
  if (cfg.useGithubAuth && token && !Object.keys(headers).some((h) => h.toLowerCase() === 'authorization')) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}
