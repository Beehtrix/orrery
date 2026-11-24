import { describe, expect, it } from 'vitest';
import { instantiate } from '../server/mcp/catalog';
import { exportMcpConfig, guessEnvTag, importMcpConfig } from '../server/mcp/importer';
import type { McpServerConfig } from '../server/mcp/types';

const COPILOT_CONFIG = `{
  // comments are allowed
  "mcpServers": {
    "pi-hub-db-prd": {
      "type": "stdio",
      "command": "C:\\\\Projects\\\\azure-postgresql-mcp\\\\venv\\\\Scripts\\\\python.exe",
      "args": ["C:\\\\Projects\\\\azure-postgresql-mcp\\\\src\\\\azure_postgresql_mcp.py"],
      "env": { "PGHOST": "db.postgres.database.azure.com", "PGUSER": "me@corp.com", "PGDATABASE": "recon", "AZURE_USE_AAD": "True", "AZURE_SUBSCRIPTION_ID": "x" }
    },
    "mssql-stg": { "command": "C:/v/python.exe", "args": ["C:/Projects/mcp-mssql/server.py"], "env": { "MSSQL_SERVER": "sql.stg.internal" } },
    "github": { "type": "http", "url": "https://api.githubcopilot.com/mcp/" },
    "datadog": { "type": "http", "url": "https://mcp.datadoghq.com/v1/mcp", "headers": { "DD_API_KEY": "\${input:dd}" } },
    "microsoft/azure-devops-mcp": { "command": "npx", "args": ["-y", "@azure-devops/mcp@latest", "acme-org"] },
    "azure": { "type": "local", "command": "C:\\\\Users\\\\me\\\\AppData\\\\Roaming\\\\fnm\\\\aliases\\\\default\\\\npx.cmd", "args": ["-y", "@azure/mcp@latest", "server", "start"] },
    "custom": { "command": "C:\\\\tools\\\\thing.exe", "args": [] },
  }
}`;

describe('exportMcpConfig', () => {
  const server: McpServerConfig = {
    name: 'datadog-prd',
    title: 'Datadog',
    catalogId: 'datadog',
    transport: 'http',
    url: 'https://mcp.datadoghq.com/v1/mcp',
    env: {},
    headers: { DD_API_KEY: 'real-key', DD_APPLICATION_KEY: '${env:DD_APP}', 'X-Site': 'us3' },
    envTag: 'prd',
    readOnly: true,
    toolAllow: ['search_logs'],
    toolDeny: ['delete_monitor'],
    oauth: false,
    enabled: true,
  };

  it('leaves secret values out and keeps the rest, references included', () => {
    // Given a server holding a secret value and a reference
    // When it is exported
    const [exported] = exportMcpConfig([server]).servers;

    // Then only the secret value is blanked
    expect(exported.headers).toEqual({ DD_API_KEY: '', DD_APPLICATION_KEY: '${env:DD_APP}', 'X-Site': 'us3' });
    expect(JSON.stringify(exported)).not.toContain('real-key');
  });

  it('imports the exported file as is and asks for the missing secrets', () => {
    // Given an exported file
    const text = JSON.stringify(exportMcpConfig([server]));

    // When it is imported
    const result = importMcpConfig(text);

    // Then the server comes back with its policies, and the blank secret is reported
    expect(result.servers).toEqual([{ ...server, headers: { ...server.headers, DD_API_KEY: '' } }]);
    expect(result.warnings).toEqual(['datadog-prd: fill in DD_API_KEY on the MCP Servers page (secrets are not exported).']);
  });
});

describe('importMcpConfig', () => {
  const result = importMcpConfig(COPILOT_CONFIG);
  const byName = Object.fromEntries(result.servers.map((s) => [s.name, s]));

  it('maps azure-postgresql-mcp to the built-in read-only PostgreSQL server', () => {
    const pg = byName['pi-hub-db-prd'];
    expect(pg.catalogId).toBe('postgres');
    expect(pg.args).toEqual(['${builtin:postgres}']);
    expect(pg.env.PGHOST).toBe('db.postgres.database.azure.com');
    expect(pg.env.AZURE_SUBSCRIPTION_ID).toBeUndefined();
    expect(pg.envTag).toBe('prd');
    expect(pg.readOnly).toBe(true);
  });

  it('maps the Python SQL Server MCP to the built-in one with Windows auth', () => {
    const ms = byName['mssql-stg'];
    expect(ms.catalogId).toBe('mssql');
    expect(ms.env.MSSQL_SERVER).toBe('sql.stg.internal');
    expect(ms.env.MSSQL_AUTH).toBe('windows');
    expect(ms.envTag).toBe('stg');
  });

  it('uses the GitHub sign-in for the GitHub server and OAuth for other remote ones', () => {
    expect(byName.github.useGithubAuth).toBe(true);
    expect(byName.github.oauth).toBe(false);
    expect(byName.datadog.oauth).toBe(true);
  });

  it('blanks VS Code input prompts and warns', () => {
    expect(byName.datadog.headers.DD_API_KEY).toBe('');
    expect(result.warnings.some((w) => w.includes('datadog'))).toBe(true);
  });

  it('turns Windows npx paths into portable commands', () => {
    expect(byName['microsoft-azure-devops-mcp'].command).toBe('npx');
    expect(byName['microsoft-azure-devops-mcp'].catalogId).toBe('azure-devops');
    expect(byName.azure.command).toBe('npx');
    expect(byName.azure.transport).toBe('stdio');
  });

  it('disables servers with Windows-only executables', () => {
    expect(byName.custom.enabled).toBe(false);
    expect(result.warnings.some((w) => w.startsWith('custom'))).toBe(true);
  });
});

describe('guessEnvTag', () => {
  it.each([
    ['pi-hub-db-prd', 'prd'],
    ['ecom-db-stg', 'stg'],
    ['mssql-dev', 'dev'],
    ['local-db', 'local'],
    ['github', 'none'],
    ['production-logs', 'prd'],
    ['devops-tools', 'none'],
  ])('%s -> %s', (name, tag) => {
    expect(guessEnvTag(name)).toBe(tag);
  });
});

describe('catalog', () => {
  it('fills templates and drops empty values', () => {
    const cfg = instantiate('postgres', 'orders-prd', { host: 'h', database: 'd', user: 'u', envTag: 'prd' });
    expect(cfg.env).toMatchObject({ PGHOST: 'h', PGDATABASE: 'd', PGUSER: 'u', PGPORT: '5432', AZURE_USE_AAD: 'true' });
    expect(cfg.env.PGPASSWORD).toBeUndefined();
    expect(cfg.envTag).toBe('prd');
  });

  it('requires required fields', () => {
    expect(() => instantiate('datadog', 'dd', {})).toThrow(/API key is required/);
  });
});
