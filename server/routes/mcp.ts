import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { all } from '../db.js';
import { CATALOG, instantiate } from '../mcp/catalog.js';
import { exportMcpConfig, importMcpConfig } from '../mcp/importer.js';
import { forgetOAuth, hasOAuthTokens } from '../mcp/oauth.js';
import { redact, unredact } from '../mcp/store.js';
import type { McpServerConfig } from '../mcp/types.js';
import { upstream } from '../mcp/upstream.js';
import { errorMessage, escapeHtml, slug } from '../util.js';
import { str, validateServer } from '../validate.js';
import { HttpError, body, param, query } from '../http.js';
import { guard } from '../http.js';

export function importFiles(): string[] {
  try {
    return existsSync(config.importDir)
      ? readdirSync(config.importDir).filter((f) => /\.jsonc?$/i.test(f) && statSync(path.join(config.importDir, f)).isFile())
      : [];
  } catch {
    return [];
  }
}

export async function importText(text: string, overwrite: boolean): Promise<{ added: string[]; skipped: string[]; warnings: string[] }> {
  const result = importMcpConfig(text);
  const added: string[] = [];
  const skipped: string[] = [];
  for (const imported of result.servers) {
    let server: McpServerConfig;
    try {
      server = validateServer(imported);
    } catch (e) {
      result.warnings.push(`${imported.name || 'A server'}: skipped (${errorMessage(e)})`);
      continue;
    }
    if (upstream.config(server.name) && !overwrite) {
      skipped.push(server.name);
      continue;
    }
    await upstream.upsert(server);
    added.push(server.name);
  }
  return { added, skipped, warnings: result.warnings };
}

/** Imports every mounted config file once, when no servers exist yet. */
export async function autoImport(): Promise<void> {
  if (upstream.names().length > 0) {
    return;
  }
  for (const file of importFiles()) {
    try {
      const r = await importText(readFileSync(path.join(config.importDir, file), 'utf8'), false);
      console.log(`Imported ${r.added.length} MCP server(s) from ${file}`);
    } catch (e) {
      console.warn(`Could not import ${file}: ${errorMessage(e)}`);
    }
  }
}

export function registerMcpRoutes(app: FastifyInstance): void {
  // ---------- MCP servers ----------
  app.get('/api/mcp', async () => upstream.statusList().map((s) => ({ ...s, oauthSignedIn: hasOAuthTokens(s.name) })));
  app.get('/api/mcp-catalog', async () => CATALOG);
  app.get('/api/mcp-export', async () => exportMcpConfig(upstream.names().flatMap((n) => upstream.config(n) ?? [])));

  app.get('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    const cfg = upstream.config(name);
    if (!cfg) {
      throw new HttpError(404, 'Unknown server');
    }
    return {
      config: redact(cfg),
      status: upstream.status(name),
      tools: upstream.tools(name),
      logs: upstream.logs(name).slice(-100),
      oauthSignedIn: hasOAuthTokens(name),
    };
  });

  app.put('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    const incoming = { ...body<McpServerConfig>(req), name: body<McpServerConfig>(req).name ?? name };
    const existing = upstream.config(name);
    const cfg = validateServer(unredact(incoming, existing));
    if (cfg.name !== name) {
      if (upstream.config(cfg.name)) {
        throw new HttpError(409, `A server named ${cfg.name} already exists`);
      }
      await upstream.remove(name);
    }
    await upstream.upsert(cfg);
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp', async (req) => {
    const cfg = validateServer(body<McpServerConfig>(req));
    if (upstream.config(cfg.name)) {
      throw new HttpError(409, `A server named ${cfg.name} already exists`);
    }
    await upstream.upsert(cfg);
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp/from-catalog', async (req) => {
    const b = body<{ catalogId: string; name?: string; values?: Record<string, string> }>(req);
    const entry = CATALOG.find((c) => c.id === b.catalogId);
    if (!entry) {
      throw new HttpError(400, 'Unknown catalog entry');
    }
    const name = slug(b.name || entry.defaultName);
    if (upstream.config(name)) {
      throw new HttpError(409, `A server named ${name} already exists`);
    }
    let cfg: McpServerConfig;
    try {
      cfg = validateServer(instantiate(entry.id, name, b.values ?? {}));
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(400, errorMessage(e));
    }
    await upstream.upsert(cfg);
    return upstream.status(name);
  });

  app.post('/api/mcp-import', async (req) => {
    const b = body<{ text: string; overwrite?: boolean }>(req);
    try {
      return await importText(str(b.text, 'text', 500_000), !!b.overwrite);
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(400, `Could not import: ${errorMessage(e)}`);
    }
  });

  app.delete('/api/mcp/:name', async (req) => {
    const name = param(req, 'name');
    await upstream.remove(name);
    forgetOAuth(name);
    return { ok: true };
  });

  app.post('/api/mcp/:name/reconnect', async (req) => {
    const name = param(req, 'name');
    if (!upstream.config(name)) {
      throw new HttpError(404, 'Unknown server');
    }
    await upstream.connect(name);
    return upstream.status(name);
  });

  app.post('/api/mcp/:name/enabled', async (req) => {
    const cfg = upstream.config(param(req, 'name'));
    if (!cfg) {
      throw new HttpError(404, 'Unknown server');
    }
    await upstream.upsert({ ...cfg, enabled: !!body<{ enabled: boolean }>(req).enabled });
    return upstream.status(cfg.name);
  });

  app.post('/api/mcp/:name/oauth/start', async (req) => {
    return guard(400, async () => ({ url: await upstream.startOAuth(param(req, 'name')) }));
  });

  app.post('/api/mcp/:name/oauth/forget', async (req) => {
    const name = param(req, 'name');
    forgetOAuth(name);
    void upstream.connect(name);
    return { ok: true };
  });

  app.post('/api/mcp/:name/call', async (req) => {
    const b = body<{ tool: string; args?: Record<string, unknown> }>(req);
    return upstream.callTool(param(req, 'name'), str(b.tool, 'tool', 200), b.args ?? {}, 'ui');
  });

  app.get('/oauth/callback', async (req, reply) => {
    const q = query(req);
    const html = (title: string, text: string): string =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;padding:40px"><h2>${title}</h2><p>${text}</p><script>setTimeout(()=>window.close(),3000)</script>`;
    if (q.error || !q.code || !q.state) {
      return reply
        .type('text/html')
        .code(400)
        .send(html('Sign-in failed', escapeHtml(q.error_description ?? q.error ?? 'Missing code')));
    }
    try {
      const name = await upstream.finishOAuth(q.state, q.code);
      return reply.type('text/html').send(html('Signed in', `${escapeHtml(name)} is connected. You can close this tab.`));
    } catch (e) {
      return reply
        .type('text/html')
        .code(400)
        .send(html('Sign-in failed', escapeHtml(errorMessage(e))));
    }
  });

  // ---------- audit ----------
  app.get('/api/audit', async (req) => {
    const q = query(req);
    const limit = Math.min(1000, Number(q.limit ?? 200));
    return q.server
      ? all('SELECT * FROM tool_calls WHERE server = ? ORDER BY ts DESC LIMIT ?', q.server, limit)
      : all('SELECT * FROM tool_calls ORDER BY ts DESC LIMIT ?', limit);
  });
}
