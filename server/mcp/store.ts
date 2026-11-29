import { all, one, run } from '../db.js';
import { decrypt, encrypt } from '../vault.js';
import { warnUndecryptable } from '../settings.js';
import type { McpServerConfig } from './types.js';

interface Row {
  name: string;
  config: string;
  secret: string | null;
}

/** env and headers often hold credentials, so they are stored encrypted apart from the rest of the config. */
function fromRow(row: Row): McpServerConfig {
  const cfg = JSON.parse(row.config) as McpServerConfig;
  let secret: { env?: Record<string, string>; headers?: Record<string, string> } = {};
  if (row.secret) {
    try {
      secret = JSON.parse(decrypt(row.secret));
    } catch {
      warnUndecryptable(`mcp.${row.name}`);
      secret = {};
    }
  }
  return { ...cfg, env: secret.env ?? {}, headers: secret.headers ?? {} };
}

export const mcpStore = {
  list(): McpServerConfig[] {
    return all<Row>('SELECT name, config, secret FROM mcp_servers ORDER BY name').map(fromRow);
  },
  get(name: string): McpServerConfig | undefined {
    const row = one<Row>('SELECT name, config, secret FROM mcp_servers WHERE name = ?', name);
    return row ? fromRow(row) : undefined;
  },
  save(cfg: McpServerConfig): void {
    const { env, headers, ...rest } = cfg;
    run(
      'INSERT INTO mcp_servers(name, config, secret, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET config = excluded.config, secret = excluded.secret, updated_at = excluded.updated_at',
      cfg.name,
      JSON.stringify(rest),
      encrypt(JSON.stringify({ env, headers })),
      Date.now(),
    );
  },
  delete(name: string): void {
    run('DELETE FROM mcp_servers WHERE name = ?', name);
  },
};

export const MASK = '********';
const SECRETISH = /token|secret|password|passwd|key|authorization|cookie|pat$/i;

export function isSecretKey(key: string): boolean {
  return SECRETISH.test(key);
}

/** Config as sent to the browser: secret-looking values are masked. */
export function redact(cfg: McpServerConfig): McpServerConfig {
  const hide = (rec: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, isSecretKey(k) && v && !v.startsWith('${') ? MASK : v]));
  return { ...cfg, env: hide(cfg.env), headers: hide(cfg.headers) };
}

/** Keeps the stored value wherever the browser sent back the mask. */
export function unredact(incoming: McpServerConfig, existing: McpServerConfig | undefined): McpServerConfig {
  const keep = (next: Record<string, string>, prev: Record<string, string> | undefined): Record<string, string> =>
    Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v === MASK ? (prev?.[k] ?? '') : v]));
  return { ...incoming, env: keep(incoming.env ?? {}, existing?.env), headers: keep(incoming.headers ?? {}, existing?.headers) };
}
