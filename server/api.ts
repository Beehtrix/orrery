import type { FastifyInstance } from 'fastify';
import { installAppApi } from './app-api/catalog.js';
import { registerConfigShareRoutes } from './config-share.js';
import { registerDependabotRoutes } from './dependabot/routes.js';
import { registerDeployRoutes } from './deploy/routes.js';
import { registerE2eRoutes } from './e2e/routes.js';
import { registerFlowRoutes } from './flows/routes.js';
import { registerMonitoringRoutes } from './monitoring/routes.js';
import { registerRabbitRoutes } from './rabbitmq/routes.js';
import { registerReviewRoutes } from './reviews/routes.js';
import { registerRoutes } from './routes.js';
import { registerUpdateRoutes } from './update/routes.js';

/** Every /api route of the app; the catalog records them so the chat agent can call them. */
export function registerApi(app: FastifyInstance): void {
  installAppApi(app);
  registerRoutes(app);
  registerMonitoringRoutes(app);
  registerDeployRoutes(app);
  registerFlowRoutes(app);
  registerDependabotRoutes(app);
  registerReviewRoutes(app);
  registerRabbitRoutes(app);
  registerE2eRoutes(app);
  registerUpdateRoutes(app);
  registerConfigShareRoutes(app);
}
