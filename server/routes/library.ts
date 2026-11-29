import type { FastifyInstance } from 'fastify';
import { deleteLibraryFile, exportLibrary, importLibrary, LIBRARY_EXPORT_FORMAT, listLibrary, readLibraryFile, writeLibraryFile } from '../library.js';
import { errorMessage } from '../util.js';
import { str } from '../validate.js';
import { HttpError, body, query } from '../http.js';
import { guard } from '../http.js';


export function registerLibraryRoutes(app: FastifyInstance): void {
  // ---------- agents and skills ----------
  app.get('/api/library', async () => listLibrary());
  app.get('/api/library/file', async (req) => {
    return guard(400, async () => ({ path: query(req).path, content: readLibraryFile(String(query(req).path)) }));
  });
  app.put('/api/library/file', async (req) => {
    const b = body<{ path: string; content: string }>(req);
    try {
      writeLibraryFile(str(b.path, 'path', 300), String(b.content ?? ''));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { ok: true };
  });
  app.delete('/api/library/file', async (req) => {
    try {
      deleteLibraryFile(String(query(req).path));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return { ok: true };
  });
  app.get('/api/library/export', async (req, reply) => {
    const paths = String(query(req).paths ?? '')
      .split(',')
      .filter(Boolean);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="orrery-library-${new Date().toISOString().slice(0, 10)}.json"`)
      .send(JSON.stringify(exportLibrary(paths), null, 2));
  });
  app.post('/api/library/import', async (req) => {
    const b = body<{ format?: unknown; files?: unknown; overwrite?: unknown }>(req);
    if (b.format !== undefined && b.format !== LIBRARY_EXPORT_FORMAT) {
      throw new HttpError(400, 'Not a Orrery agents and skills export');
    }
    const files = Array.isArray(b.files) ? (b.files as { path?: unknown; content?: unknown }[]) : [];
    if (!files.length || files.length > 500 || files.some((f) => typeof f?.path !== 'string' || typeof f.content !== 'string')) {
      throw new HttpError(400, 'files must be 1 to 500 { path, content } entries');
    }
    return guard(400, async () => importLibrary(files as { path: string; content: string }[], b.overwrite === true));
  });
}
