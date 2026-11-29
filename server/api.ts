import type { FastifyInstance } from 'fastify';
import { installAppApi } from './app-api/catalog.js';
import { registerCompareRoutes } from './compare/routes.js';
import { registerConfigShareRoutes } from './config-share.js';
import { registerDependabotRoutes } from './dependabot/routes.js';
import { registerDeployRoutes } from './deploy/routes.js';
import { registerE2eRoutes } from './e2e/routes.js';
import { registerFlowRoutes } from './flows/routes.js';
import { registerMonitoringRoutes } from './monitoring/routes.js';
import { registerRabbitRoutes } from './rabbitmq/routes.js';
import { registerReviewRoutes } from './reviews/routes.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAutomationsRoutes } from './routes/automations.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerRunsRoutes } from './routes/runs.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerSigninsRoutes } from './routes/signins.js';
import { registerWorkitemsRoutes } from './routes/workitems.js';
import { registerUpdateRoutes } from './update/routes.js';

/** Every /api route of the app; the catalog records them so the chat agent can call them. */
export function registerApi(app: FastifyInstance): void {
  installAppApi(app);
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      console.error(err);
    }
    void reply.code(status).send({ error: err.message });
  });
  registerAuthRoutes(app);
  registerSetupRoutes(app);
  registerSigninsRoutes(app);
  registerMcpRoutes(app);
  registerRunsRoutes(app);
  registerWorkitemsRoutes(app);
  registerAutomationsRoutes(app);
  registerLibraryRoutes(app);
  registerSettingsRoutes(app);
  registerMonitoringRoutes(app);
  registerDeployRoutes(app);
  registerFlowRoutes(app);
  registerDependabotRoutes(app);
  registerReviewRoutes(app);
  registerRabbitRoutes(app);
  registerE2eRoutes(app);
  registerCompareRoutes(app);
  registerUpdateRoutes(app);
  registerConfigShareRoutes(app);
}
