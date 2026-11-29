import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { APP_TOOLS, type AppToolName, runAppTool } from '../app-api/tools.js';
import { config } from '../config.js';
import { verifyToken } from '../mcp/tokens.js';
import { upstream } from '../mcp/upstream.js';
import { datadogAppUrl, evidenceLogsUrl } from '../monitoring/datadog.js';
import { reportShape } from '../monitoring/schema.js';
import { portalMfaCode } from '../portals.js';
import { errorMessage } from '../util.js';
import type { BridgeHandlers } from './types.js';

const findingSchema = z.object({
  severity: z.enum(['blocker', 'major', 'minor', 'nit']),
  file: z.string().optional(),
  line: z.number().int().optional(),
  message: z.string(),
  suggestion: z.string().optional(),
});

const handlers = new Map<string, BridgeHandlers>();

export function registerBridgeHandlers(runId: string, h: BridgeHandlers): () => void {
  handlers.set(runId, h);
  return () => handlers.delete(runId);
}

export const BRIDGE_TOOLS = {
  ask_human:
    'Ask the human a question when you are blocked or a decision is ambiguous. After calling this tool, STOP: end your turn immediately. The answer arrives as your next message.',
  submit_review: 'Reviewer only: submit the structured result of the code review. Call exactly once at the end.',
  report_status:
    'Report the final result: a short summary, the pull request URL once created, the Confluence page URL of a test, the test outcome (passed, failed, partial or blocked) and, for a test, one finding per failed case.',
  report_progress: 'Tell the human what you are doing right now in one short sentence and how far you are (done of total). It does not end your turn.',
};

function createServer(runId: string, h: BridgeHandlers): McpServer {
  const server = new McpServer({ name: 'orchestrator', version: config.version });
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
  server.registerTool('ask_human', { description: BRIDGE_TOOLS.ask_human, inputSchema: { question: z.string() } }, ({ question }) => {
    h.askHuman(question);
    return text('Question delivered. End your turn now; the answer arrives as the next user message.');
  });
  server.registerTool(
    'submit_review',
    {
      description: BRIDGE_TOOLS.submit_review,
      inputSchema: { verdict: z.enum(['approve', 'request_changes']), summary: z.string(), findings: z.array(findingSchema) },
    },
    (review) => {
      h.submitReview(review);
      return text('Review recorded.');
    },
  );
  server.registerTool(
    'report_status',
    {
      description: BRIDGE_TOOLS.report_status,
      inputSchema: {
        summary: z.string(),
        pullRequestUrl: z.string().optional(),
        pageUrl: z.string().optional(),
        outcome: z.enum(['passed', 'failed', 'partial', 'blocked']).optional(),
        findings: z
          .array(
            z.object({
              id: z.string().describe('Test case id, e.g. TC12'),
              title: z.string(),
              severity: z.enum(['blocker', 'major', 'minor']),
              expected: z.string().optional(),
              actual: z.string().optional(),
              evidence: z.string().optional().describe('Datadog link, request/response or page anchor'),
            }),
          )
          .optional()
          .describe('Testers only: one entry per failed case'),
      },
    },
    (status) => {
      h.reportStatus(status);
      return text('Status recorded.');
    },
  );
  server.registerTool(
    'report_progress',
    {
      description: BRIDGE_TOOLS.report_progress,
      inputSchema: { summary: z.string(), done: z.number().int().min(0).optional(), total: z.number().int().min(1).optional() },
    },
    (progress) => {
      h.reportProgress(progress);
      return text('Progress recorded.');
    },
  );
  server.registerTool(
    'datadog_logs_link',
    {
      description:
        'Testers only: the Datadog Logs Explorer URL for a test case, to put in the Logs column of the test page. Give the correlation id of the request (and its service and env), or a query, and the UTC time of the call. Always use this instead of writing the URL yourself.',
      inputSchema: {
        correlationId: z.string().optional(),
        service: z.string().optional(),
        env: z.string().optional(),
        query: z.string().optional(),
        at: z.string().optional().describe('ISO UTC time of the request; the link covers 30 minutes around it'),
        minutes: z.number().int().min(1).optional().describe('Half the width of the time window in minutes'),
      },
    },
    (input) => {
      try {
        const server = upstream
          .names()
          .map((n) => upstream.config(n))
          .find((c) => c?.enabled && (c.catalogId === 'datadog' || /datadoghq/i.test(c.url ?? '')));
        return text(evidenceLogsUrl(datadogAppUrl(server?.url), input));
      } catch (e) {
        return { ...text(errorMessage(e)), isError: true };
      }
    },
  );
  server.registerTool(
    'portal_mfa_code',
    {
      description:
        'Testers only: the current 6-digit authenticator code of a vendor portal account listed in your prompt, for its MFA prompt. Valid about 30 seconds.',
      inputSchema: { portal: z.string() },
    },
    ({ portal }) => {
      try {
        return text(portalMfaCode(portal));
      } catch (e) {
        return { ...text(errorMessage(e)), isError: true };
      }
    },
  );
  if (h.submitReport) {
    server.registerTool(
      'submit_report',
      {
        description: 'Monitoring runs only: submit the final structured monitoring report. Call exactly once at the end, after all checks.',
        inputSchema: reportShape,
      },
      (report) => {
        h.submitReport!(report);
        return text('Report stored.');
      },
    );
  }
  if (h.app) {
    const host = h.app;
    for (const name of Object.keys(APP_TOOLS) as AppToolName[]) {
      server.registerTool(name, { description: APP_TOOLS[name].description, inputSchema: APP_TOOLS[name].shape }, async (args: Record<string, unknown>) => {
        const result = await runAppTool(name, args, runId, host);
        return { ...text(result.text), isError: result.isError };
      });
    }
  }
  return server;
}

/** Loopback MCP server ("orchestrator") through which agents ask questions and report results. */
export function registerBridge(app: FastifyInstance): void {
  app.post('/bridge/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const grant = verifyToken(req.headers.authorization);
    const h = handlers.get(runId);
    if (!grant || grant.runId !== runId || !h) {
      return reply.code(401).send({ error: 'invalid token' });
    }
    reply.hijack();
    const server = createServer(runId, h);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
}
