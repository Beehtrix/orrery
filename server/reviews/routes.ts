import type { FastifyInstance } from 'fastify';
import { errorMessage } from '../util.js';
import { type ReviewWatchConfig, myTeams, orgTeams, reviews, teamMembers } from './service.js';

const wrap = async <T>(status: number, fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw Object.assign(new Error(errorMessage(e)), { statusCode: status });
  }
};

export function registerReviewRoutes(app: FastifyInstance): void {
  app.get('/api/reviews', async () => reviews.view());

  app.put('/api/reviews/config', async (req) => wrap(400, () => reviews.saveConfig((req.body ?? {}) as Partial<ReviewWatchConfig>)));

  app.post('/api/reviews/check', async () => {
    await reviews.check();
    return reviews.view();
  });

  app.post('/api/reviews/ignore', async (req) => {
    const body = (req.body ?? {}) as { urls?: unknown; ignored?: unknown };
    return wrap(400, () => reviews.ignore(body.urls, body.ignored !== false));
  });

  app.get('/api/reviews/teams', async () => wrap(502, () => myTeams()));

  app.get('/api/reviews/org-teams', async () => wrap(502, () => orgTeams()));

  app.get('/api/reviews/members', async (req) => wrap(502, () => teamMembers(String((req.query as { teams?: string }).teams ?? '').split(','))));
}
