import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { passphraseSet } from '../auth.js';
import { config } from '../config.js';
import { upstream } from '../mcp/upstream.js';
import { settings } from '../settings.js';
import { signInStatus } from '../signin/signin.js';
import { str } from '../validate.js';
import { HttpError, body } from '../http.js';
import { settingsView } from './settings.js';
import { importFiles, importText } from './mcp.js';

export function registerSetupRoutes(app: FastifyInstance): void {
  // ---------- setup ----------
  app.get('/api/setup/state', async () => {
    const mcp = upstream.statusList();
    return {
      completed: settings.get<boolean>('setup.completed', false),
      passphraseSet: passphraseSet(),
      signins: await signInStatus(),
      mcp: {
        total: mcp.length,
        connected: mcp.filter((s) => s.state === 'connected').length,
        failed: mcp.filter((s) => s.state === 'failed' || s.state === 'needs-auth').length,
      },
      importFiles: importFiles(),
      settings: settingsView(),
    };
  });

  app.post('/api/setup/complete', async () => {
    settings.set('setup.completed', true);
    return { ok: true };
  });

  app.post('/api/setup/import-file', async (req) => {
    const file = str(body<{ file: string }>(req).file, 'file', 200);
    if (!importFiles().includes(file)) {
      throw new HttpError(404, 'File not found in the import folder');
    }
    return importText(readFileSync(path.join(config.importDir, file), 'utf8'), !!body<{ overwrite?: boolean }>(req).overwrite);
  });
}
