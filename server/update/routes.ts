import type { FastifyInstance } from 'fastify';
import { errorMessage } from '../util.js';
import { updates } from './service.js';

const wrap = async <T>(status: number, fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw Object.assign(new Error(errorMessage(e)), { statusCode: status });
  }
};

export function registerUpdateRoutes(app: FastifyInstance): void {
  app.get('/api/update', async () => updates.view());

  app.post('/api/update/check', async () => {
    await updates.check().catch(() => undefined);
    return updates.view();
  });

  app.post('/api/update/apply', async () =>
    wrap(409, async () => {
      await updates.apply();
      return updates.view();
    }),
  );

  app.delete('/api/update/job', async () => {
    updates.dismissJob();
    return updates.view();
  });
}
