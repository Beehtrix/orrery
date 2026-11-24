import { DefaultAzureCredential } from '@azure/identity';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import sql from 'mssql';
import { z } from 'zod';
import { checkReadOnlySql } from '../mcp/policy.js';

const env = process.env;
const readOnly = (env.MSSQL_READONLY ?? 'true') !== 'false';
const maxRows = Number(env.MSSQL_MAX_ROWS ?? 500);
const auth = (env.MSSQL_AUTH ?? 'windows').toLowerCase();
const credential = auth === 'aad' ? new DefaultAzureCredential() : undefined;

/** Accepts host, host,port and host\instance like SQL Server Management Studio. */
function parseServer(value: string): { server: string; port?: number; instanceName?: string } {
  const [hostPart, port] = value.split(',');
  const [server, instanceName] = hostPart.split('\\');
  return { server: server.trim(), port: port ? Number(port) : undefined, instanceName: instanceName?.trim() };
}

async function connectionConfig(database: string): Promise<sql.config> {
  const target = parseServer(env.MSSQL_SERVER ?? 'localhost');
  const base: sql.config = {
    ...target,
    database,
    options: {
      encrypt: (env.MSSQL_ENCRYPT ?? 'true') !== 'false',
      trustServerCertificate: (env.MSSQL_TRUST_CERT ?? 'true') !== 'false',
      instanceName: target.instanceName,
      appName: 'orrery',
    },
    requestTimeout: Number(env.MSSQL_TIMEOUT_MS ?? 30_000),
    connectionTimeout: 20_000,
    pool: { max: 3, min: 0, idleTimeoutMillis: 60_000 },
  };
  if (auth === 'sql') {
    return { ...base, user: env.MSSQL_USER, password: env.MSSQL_PASSWORD };
  }
  if (auth === 'aad') {
    const token = await credential!.getToken('https://database.windows.net/.default');
    return { ...base, authentication: { type: 'azure-active-directory-access-token', options: { token: token.token } } };
  }
  // Domain account over NTLM with the credentials of the Windows sign-in.
  return {
    ...base,
    authentication: { type: 'ntlm', options: { domain: env.MSSQL_DOMAIN ?? '', userName: env.MSSQL_USER ?? '', password: env.MSSQL_PASSWORD ?? '' } },
  };
}

const pools = new Map<string, Promise<sql.ConnectionPool>>();

function pool(database?: string): Promise<sql.ConnectionPool> {
  const db = database || env.MSSQL_DATABASE || 'master';
  let p = pools.get(db);
  if (!p) {
    p = connectionConfig(db).then((cfg) => new sql.ConnectionPool(cfg).connect());
    p.catch(() => pools.delete(db));
    pools.set(db, p);
  }
  return p;
}

interface QueryOutput {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
}

/** Read-only servers run every statement in a transaction that is always rolled back. */
async function query(text: string, database?: string, params: Record<string, unknown> = {}): Promise<QueryOutput> {
  const p = await pool(database);
  const tx = new sql.Transaction(p);
  await tx.begin();
  try {
    const req = new sql.Request(tx);
    req.arrayRowMode = true;
    for (const [k, v] of Object.entries(params)) {
      req.input(k, v);
    }
    const res = await req.query(text);
    if (readOnly) {
      await tx.rollback();
    } else {
      await tx.commit();
    }
    const columns = ((res as unknown as { columns?: { name: string }[][] }).columns?.[0] ?? []).map((c) => c.name);
    const rows = (res.recordset ?? []) as unknown as unknown[][];
    return { columns, rows: rows.slice(0, maxRows), rowCount: rows.length, truncated: rows.length > maxRows };
  } catch (e) {
    await tx.rollback().catch(() => undefined);
    throw e;
  }
}

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val)) }] });
const error = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
const dbArg = z.string().optional().describe(`Database name (default ${env.MSSQL_DATABASE ?? 'master'})`);

const server = new McpServer({ name: 'orrery-mssql', version: '0.1.0' });

server.registerTool(
  'list_databases',
  { description: 'List the user databases on the SQL Server instance.', annotations: { readOnlyHint: true } },
  async () => {
    try {
      return json(await query('SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name'));
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'list_tables',
  {
    description: 'List tables of a database, optionally filtered by schema.',
    inputSchema: { database: dbArg, schema: z.string().optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ database, schema }) => {
    try {
      return json(
        await query(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES
           WHERE (@schema IS NULL OR TABLE_SCHEMA = @schema) ORDER BY TABLE_SCHEMA, TABLE_NAME`,
          database,
          { schema: schema ?? null },
        ),
      );
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'describe_table',
  {
    description: 'Column names and types of a table.',
    inputSchema: { database: dbArg, schema: z.string().default('dbo'), table: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ database, schema, table }) => {
    try {
      return json(
        await query(
          `SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table ORDER BY ORDINAL_POSITION`,
          database,
          { schema, table },
        ),
      );
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'query',
  {
    description: `Run a T-SQL query and return columns and rows as JSON (at most ${maxRows} rows).${readOnly ? ' Read-only: only a single SELECT/WITH statement is allowed.' : ''}`,
    inputSchema: { database: dbArg, sql: z.string() },
    annotations: { readOnlyHint: readOnly },
  },
  async ({ database, sql: text }) => {
    if (readOnly) {
      const problem = checkReadOnlySql(text);
      if (problem) {
        return error(problem);
      }
    }
    try {
      return json(await query(text, database));
    } catch (e) {
      return error(e);
    }
  },
);

await server.connect(new StdioServerTransport());
