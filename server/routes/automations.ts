import type { FastifyInstance } from 'fastify';
import { AUTOMATION_TEMPLATES, type Automation, scheduler } from '../automations.js';
import { HttpError, param } from '../http.js';
import { body } from '../http.js';
import { guard } from '../http.js';


export function registerAutomationsRoutes(app: FastifyInstance): void {
  // ---------- automations ----------
  app.get('/api/automations', async () => scheduler.list());
  app.get('/api/automation-templates', async () => AUTOMATION_TEMPLATES);
  app.post('/api/automations', async (req) => {
    return guard(400, async () => scheduler.save({ ...body<Partial<Automation>>(req), id: undefined }));
  });
  app.put('/api/automations/:id', async (req) => {
    if (!scheduler.get(param(req, 'id'))) {
      throw new HttpError(404, 'Automation not found');
    }
    return guard(400, async () => scheduler.save({ ...body<Partial<Automation>>(req), id: param(req, 'id') }));
  });
  app.delete('/api/automations/:id', async (req) => {
    scheduler.delete(param(req, 'id'));
    return { ok: true };
  });
  app.post('/api/automations/:id/run', async (req) => {
    const run = scheduler.trigger(param(req, 'id'), 'manual');
    return run?.snapshot() ?? { ok: true };
  });
}
