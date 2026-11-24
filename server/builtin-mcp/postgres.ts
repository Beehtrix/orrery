import { DefaultAzureCredential } from '@azure/identity';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pg from 'pg';
import { z } from 'zod';
import { checkReadOnlySql } from '../mcp/policy.js';

const env = process.env;
const readOnly = (env.PG_READONLY ?? 'true') !== 'false';
const maxRows = Number(env.PG_MAX_ROWS ?? 500);
const timeoutMs = Number(env.PG_TIMEOUT_MS ?? 30_000);
const useAad = /^(true|1|yes)$/i.test(env.AZURE_USE_AAD ?? '');
const host = env.PGHOST ?? 'localhost';
const isLocal = /^(localhost|127\.|host\.docker\.internal|postgres$)/i.test(host);
const credential = useAad ? new DefaultAzureCredential() : undefined;

async function aadToken(): Promise<string> {
  const token = await credential!.getToken('https://ossrdbms-aad.database.windows.net/.default');
  return token.token;
}

const pools = new Map<string, pg.Pool>();

function pool(database?: string): pg.Pool {
  const db = database || env.PGDATABASE || 'postgres';
  let p = pools.get(db);
  if (!p) {
    p = new pg.Pool({
      host,
      port: Number(env.PGPORT ?? 5432),
      database: db,
      user: env.PGUSER,
      password: useAad ? aadToken : env.PGPASSWORD,
      ssl: (env.PGSSLMODE ?? (isLocal ? 'disable' : 'require')) === 'disable' ? false : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 20_000,
    });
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

/** Runs SQL in its own transaction; read-only servers use a READ ONLY transaction that is always rolled back. */
async function query(sql: string, database?: string, params: unknown[] = []): Promise<QueryOutput> {
  const client = await pool(database).connect();
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
    const res = await client.query({ text: sql, values: params, rowMode: 'array' });
    await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    const rows = (res.rows ?? []) as unknown[][];
    return { columns: (res.fields ?? []).map((f) => f.name), rows: rows.slice(0, maxRows), rowCount: rows.length, truncated: rows.length > maxRows };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const error = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
const json = (v: unknown) => text(JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val)));

const server = new McpServer({ name: 'orrery-postgres', version: '0.1.0' });
const dbArg = z.string().optional().describe(`Database name (default ${env.PGDATABASE ?? 'postgres'})`);

server.registerTool(
  'list_databases',
  { description: 'List the databases on the PostgreSQL server.', annotations: { readOnlyHint: true } },
  async () => {
    try {
      return json(await query('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname'));
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'list_tables',
  {
    description: 'List tables and views, optionally filtered by schema.',
    inputSchema: { schema: z.string().optional(), database: dbArg },
    annotations: { readOnlyHint: true },
  },
  async ({ schema, database }) => {
    try {
      return json(
        await query(
          `SELECT table_schema, table_name, table_type FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND ($1::text IS NULL OR table_schema = $1)
           ORDER BY table_schema, table_name`,
          database,
          [schema ?? null],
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
    description: 'Columns, types and nullability of a table.',
    inputSchema: { schema: z.string().default('public'), table: z.string(), database: dbArg },
    annotations: { readOnlyHint: true },
  },
  async ({ schema, table, database }) => {
    try {
      return json(
        await query(
          `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
          database,
          [schema, table],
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
    description: `Run a SQL query and return columns and rows as JSON (at most ${maxRows} rows).${readOnly ? ' Read-only: only a single SELECT/WITH statement is allowed.' : ''}`,
    inputSchema: { sql: z.string(), database: dbArg },
    annotations: { readOnlyHint: readOnly },
  },
  async ({ sql, database }) => {
    if (readOnly) {
      const problem = checkReadOnlySql(sql);
      if (problem) {
        return error(problem);
      }
    }
    try {
      return json(await query(sql, database));
    } catch (e) {
      return error(e);
    }
  },
);

await server.connect(new StdioServerTransport());
