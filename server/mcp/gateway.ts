import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { recordBrowserAction } from '../runs/live.js';
import { isWriteTool } from './policy.js';
import { grantAllows, verifyToken } from './tokens.js';
import type { EnvTag } from './types.js';
import { upstream } from './upstream.js';

/** Returns an error message when the run may not make this data-changing call. */
type WriteGuard = (runId: string, server: string, envTag: EnvTag, tool: string) => Promise<string | undefined>;

let writeGuard: WriteGuard | undefined;

export function setMcpWriteGuard(guard: WriteGuard): void {
  writeGuard = guard;
}

function createProxy(name: string, runId: string): Server {
  const source = `run:${runId}`;
  const server = new Server({ name, version: config.version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const cfg = upstream.config(name);
    if (cfg?.enabled && upstream.status(name)?.state !== 'connected') {
      await upstream.connect(name).catch(() => undefined);
    }
    return {
      tools: upstream.visibleTools(name).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: { type: 'object', ...t.inputSchema },
        annotations: t.annotations,
      })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = req.params.arguments as Record<string, unknown> | undefined;
    const info = upstream.visibleTools(name).find((t) => t.name === req.params.name);
    const cfg = upstream.config(name);
    if (writeGuard && cfg && info && isWriteTool(info)) {
      const denied = await writeGuard(runId, name, cfg.envTag, info.name);
      if (denied) {
        return { content: [{ type: 'text', text: denied }], isError: true };
      }
    }
    const result = await upstream.callTool(name, req.params.name, args, source);
    if (upstream.config(name)?.catalogId === 'playwright' && !result.isError) {
      recordBrowserAction(
        runId,
        req.params.name,
        args,
        result as Parameters<typeof recordBrowserAction>[3],
        async () =>
          (await upstream.callTool(name, 'browser_take_screenshot', { type: 'jpeg' }, `${source}:live-view`)) as Parameters<typeof recordBrowserAction>[3],
      );
    }

    return result;
  });
  return server;
}

/**
 * Streamable HTTP MCP endpoint per configured server (/mcp/<name>). Agent sessions talk to these
 * instead of the real servers, so credentials stay in the app and policy plus audit apply to every call.
 */
export function registerGateway(app: FastifyInstance): void {
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/:name',
    handler: async (req, reply) => {
      const { name } = req.params as { name: string };
      const grant = verifyToken(req.headers.authorization);
      if (!grant) {
        return reply.code(401).send({ error: 'invalid token' });
      }
      if (!upstream.config(name) || !grantAllows(grant, name)) {
        return reply.code(404).send({ error: 'unknown server' });
      }
      if (req.method !== 'POST') {
        return reply.code(405).header('Allow', 'POST').send();
      }
      reply.hijack();
      const server = createProxy(name, grant.runId);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    },
  });
}
