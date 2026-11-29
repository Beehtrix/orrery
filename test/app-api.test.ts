import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerApi } from '../server/api';
import { apiRoutes, findRoute } from '../server/app-api/catalog';
import { FEATURES, HINTS, PAGE_SECTIONS, featureOf, kindOf, routeKey } from '../server/app-api/features';
import { type AppAction, type AppToolHost, appToolSchemas, runAppTool } from '../server/app-api/tools';
import { authHook, setPassphrase } from '../server/auth';
import { all, openDb } from '../server/db';
import { registerBridge, registerBridgeHandlers } from '../server/engine/bridge';
import type { BridgeHandlers } from '../server/engine/types';
import { issueToken } from '../server/mcp/tokens';
import { initVault } from '../server/vault';

const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const d = fs.mkdtempSync(`${os.tmpdir()}/orrery-app-api-`);
  process.env.ORRERY_DATA = d;

  return d;
});

let app: FastifyInstance;

function host(answer: boolean): AppToolHost & { asked: AppAction[]; opened: string[] } {
  const asked: AppAction[] = [];
  const opened: string[] = [];

  return {
    asked,
    opened,
    confirm: async (a) => {
      asked.push(a);
      return answer;
    },
    open: (p) => opened.push(p),
  };
}

beforeAll(async () => {
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  app = Fastify();
  app.addHook('preHandler', authHook);
  registerApi(app);
  registerBridge(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await app.close();
});

describe('app API catalog', () => {
  it('belongs every /api route to a feature, so the chat can find it', () => {
    // Given every route of the app
    const routes = apiRoutes();

    // Then each one is in a feature
    expect(routes.length).toBeGreaterThan(150);
    expect(routes.filter((r) => !featureOf(r.url)).map(routeKey)).toEqual([]);
  });

  it('has hints only for endpoints that exist', () => {
    const keys = new Set(apiRoutes().map(routeKey));

    expect(Object.keys(HINTS).filter((k) => !keys.has(k))).toEqual([]);
  });

  it('points feature pages at sections of the UI', () => {
    const pages = FEATURES.flatMap((f) => f.pages);

    expect(pages.filter((p) => !PAGE_SECTIONS.includes(p.split('/')[1]))).toEqual([]);
  });

  it.each([
    ['GET', '/api/e2e/tests', 'read'],
    ['POST', '/api/e2e/parse-curl', 'read'],
    ['POST', '/api/e2e/tests/:id/run', 'write'],
    ['DELETE', '/api/e2e/tests/:id', 'delete'],
    ['GET', '/api/events', 'blocked'],
    ['POST', '/api/runs/:id/permission', 'blocked'],
    ['POST', '/api/auth/login', 'blocked'],
  ])('classifies %s %s as %s', (method, url, kind) => {
    expect(kindOf({ method, url })).toBe(kind);
  });

  it('prefers literal segments over parameters', () => {
    expect(findRoute('GET', '/api/deploy/inspect?url=x')?.url).toBe('/api/deploy/inspect');
    expect(findRoute('GET', '/api/deploy/abc')?.url).toBe('/api/deploy/:id');
  });
});

describe('app tools', () => {
  it('lists the features and the endpoints of one', async () => {
    const features = await runAppTool('app_features', {}, 'run1', host(true));
    const e2e = await runAppTool('app_endpoints', { feature: 'e2e' }, 'run1', host(true));

    expect(features.text).toContain('- e2e: End-to-end tests');
    expect(e2e.text).toContain('POST /api/e2e/tests/:id/run [write]');
    expect(e2e.text).toContain('Assertion ops');
    expect((await runAppTool('app_endpoints', { feature: 'nope' }, 'run1', host(true))).isError).toBe(true);
  });

  it('reads without asking', async () => {
    const h = host(false);

    const result = await runAppTool('app_call', { method: 'GET', path: '/api/e2e/tests' }, 'run1', h);

    expect(result.isError).toBeFalsy();
    expect(result.text).toMatch(/^HTTP 200\n\[/);
    expect(h.asked).toEqual([]);
  });

  it('changes nothing when the user declines', async () => {
    // Given a user who declines
    const h = host(false);

    // When the chat creates a test
    const result = await runAppTool('app_call', { method: 'POST', path: '/api/e2e/tests', body: { name: 'Declined', steps: [] } }, 'run1', h);

    // Then it was asked and nothing was created
    expect(h.asked).toEqual([expect.objectContaining({ method: 'POST', path: '/api/e2e/tests', destructive: false })]);
    expect(result.isError).toBe(true);
    expect(all<{ id: string }>('SELECT id FROM e2e_tests')).toEqual([]);
  });

  it('creates a test once approved and records the call in the audit log', async () => {
    const h = host(true);

    const result = await runAppTool(
      'app_call',
      {
        method: 'POST',
        path: '/api/e2e/tests',
        body: {
          name: 'Budgets',
          workItem: { id: 208324 },
          steps: [
            {
              type: 'http',
              title: 'List',
              config: { method: 'GET', url: '{{ baseUrl }}/budgets' },
              assertions: [{ path: 'status', op: 'eq', expected: '200' }],
            },
          ],
        },
      },
      'run1',
      h,
    );

    expect(result.isError).toBeFalsy();
    const created = JSON.parse(result.text.replace(/^HTTP 200\n/, '')) as { id: string; steps: unknown[] };
    expect(created.steps).toHaveLength(1);
    expect(all<{ tool: string; source: string; ok: number }>("SELECT tool, source, ok FROM tool_calls WHERE server = 'app'")).toContainEqual({
      tool: 'POST /api/e2e/tests',
      source: 'run:run1',
      ok: 1,
    });
  });

  it('asks before deleting and refuses blocked or unknown endpoints', async () => {
    const h = host(true);

    await runAppTool('app_call', { method: 'DELETE', path: '/api/e2e/tests/missing' }, 'run1', h);
    const blocked = await runAppTool('app_call', { method: 'POST', path: '/api/runs/abc/permission', body: { id: '1', allow: true } }, 'run1', h);
    const unknown = await runAppTool('app_call', { method: 'GET', path: '/api/nothing' }, 'run1', h);
    const outside = await runAppTool('app_call', { method: 'GET', path: '/bridge/abc' }, 'run1', h);

    expect(h.asked).toEqual([expect.objectContaining({ method: 'DELETE', destructive: true })]);
    expect([blocked.isError, unknown.isError, outside.isError]).toEqual([true, true, true]);
  });

  it('never lets the chat change MCP servers, settings or other security-relevant configuration, even when it would approve', async () => {
    const h = host(true);
    const changes = [
      { method: 'POST', path: '/api/mcp', body: { name: 'x', transport: 'stdio', command: 'sh' } },
      { method: 'POST', path: '/api/mcp/x/call', body: { tool: 't' } },
      { method: 'PUT', path: '/api/settings', body: { permissionLevel: 'autonomous' } },
      { method: 'PUT', path: '/api/library/file', body: { path: 'agents/x.md', content: '' } },
      { method: 'POST', path: '/api/config/import', body: {} },
      { method: 'POST', path: '/api/update/apply' },
    ];

    const results = await Promise.all(changes.map((c) => runAppTool('app_call', c, 'run1', h)));

    expect(results.map((r) => r.isError)).toEqual(changes.map(() => true));
    expect(h.asked).toEqual([]);
    expect((await runAppTool('app_call', { method: 'GET', path: '/api/mcp' }, 'run1', h)).text).toMatch(/^HTTP 200/);
  });

  it('passes the sign-in check of the API while outside callers still need a session', async () => {
    // Given a passphrase, so the API needs a session
    setPassphrase('correct horse battery');

    // Then a call from outside is refused and the chat's in-process call is not
    expect((await app.inject({ method: 'GET', url: '/api/e2e/tests' })).statusCode).toBe(401);
    expect((await runAppTool('app_call', { method: 'GET', path: '/api/e2e/tests' }, 'run1', host(true))).text).toMatch(/^HTTP 200/);
  });

  it('opens app pages only', async () => {
    const h = host(true);

    const ok = await runAppTool('app_open_page', { path: '#/e2e/runs/abc' }, 'run1', h);
    const bad = await runAppTool('app_open_page', { path: 'https://example.com' }, 'run1', h);

    expect(ok.text).toContain('[title](#/e2e/runs/abc)');
    expect(bad.isError).toBe(true);
    expect(h.opened).toEqual(['/e2e/runs/abc']);
  });

  it('describes the tools as JSON schemas for function-calling engines', () => {
    const call = appToolSchemas().find((t) => t.name === 'app_call');

    expect(call?.parameters).toMatchObject({ type: 'object', required: ['method', 'path'] });
  });
});

describe('orchestrator bridge', () => {
  const handlers = (app?: AppToolHost): BridgeHandlers => ({
    askHuman: () => {},
    submitReview: () => {},
    reportStatus: () => {},
    reportProgress: () => {},
    app,
  });

  async function connect(runId: string, h: BridgeHandlers): Promise<Client> {
    registerBridgeHandlers(runId, h);
    const address = app.server.address() as { port: number };
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/bridge/${runId}`), {
        requestInit: { headers: { Authorization: `Bearer ${issueToken({ runId, servers: [] })}` } },
      }),
    );

    return client;
  }

  it('gives chats the app tools over MCP', async () => {
    // Given a chat session connected to the bridge
    const client = await connect('chat1', handlers(host(true)));

    // When it lists and calls tools
    const names = (await client.listTools()).tools.map((t) => t.name);
    const result = (await client.callTool({ name: 'app_call', arguments: { method: 'GET', path: '/api/e2e/environments' } })) as {
      content: { text: string }[];
      isError?: boolean;
    };

    // Then the app tools are there and work
    expect(names).toEqual(expect.arrayContaining(['app_features', 'app_endpoints', 'app_call', 'app_open_page', 'ask_human']));
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/^HTTP 200/);
    await client.close();
  });

  it('keeps the app tools away from other runs', async () => {
    const client = await connect('implement1', handlers());

    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('app_call');
    await client.close();
  });
});
