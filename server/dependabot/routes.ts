import type { FastifyInstance } from 'fastify';
import { errorMessage } from '../util.js';
import { type DependabotConfig, dependabot } from './service.js';

const wrap = async <T>(status: number, fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw Object.assign(new Error(errorMessage(e)), { statusCode: status });
  }
};

export function registerDependabotRoutes(app: FastifyInstance): void {
  app.get('/api/dependabot', async () => dependabot.view());

  app.put('/api/dependabot/config', async (req) => wrap(400, () => dependabot.saveConfig((req.body ?? {}) as Partial<DependabotConfig>)));

  app.post('/api/dependabot/check', async (req) => {
    const start = ((req.body ?? {}) as { start?: boolean }).start === true;
    return wrap(502, async () => {
      const run = await dependabot.check(start);
      return { ...dependabot.view(), startedRunId: run?.id };
    });
  });
}
