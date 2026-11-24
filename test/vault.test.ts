import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { MASK, mcpStore, redact, unredact } from '../server/mcp/store';
import type { McpServerConfig } from '../server/mcp/types';
import { secrets, settings } from '../server/settings';
import { decrypt, encrypt, initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-test-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

const server: McpServerConfig = {
  name: 'datadog',
  transport: 'http',
  url: 'https://mcp.datadoghq.com/v1/mcp',
  env: {},
  headers: { DD_API_KEY: 'secret-api', DD_SITE: 'us1' },
  envTag: 'none',
  readOnly: false,
  toolAllow: [],
  toolDeny: [],
  oauth: false,
  enabled: true,
};

describe('vault and stores', () => {
  it('round-trips encrypted values with a random IV', () => {
    const a = encrypt('hello');
    expect(a).not.toBe(encrypt('hello'));
    expect(decrypt(a)).toBe('hello');
  });

  it('stores secrets encrypted', () => {
    secrets.set('x', 'value');
    expect(secrets.get('x')).toBe('value');
    secrets.set('x', undefined);
    expect(secrets.has('x')).toBe(false);
    settings.set('k', { a: 1 });
    expect(settings.get('k', {})).toEqual({ a: 1 });
  });

  it('keeps MCP headers encrypted and masks them for the browser', () => {
    mcpStore.save(server);
    expect(mcpStore.get('datadog')?.headers.DD_API_KEY).toBe('secret-api');
    const shown = redact(server);
    expect(shown.headers.DD_API_KEY).toBe(MASK);
    expect(shown.headers.DD_SITE).toBe('us1');
    expect(unredact(shown, server).headers.DD_API_KEY).toBe('secret-api');
  });
});
