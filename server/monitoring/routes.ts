import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errorMessage } from '../util.js';
import { DEFAULT_MONITORING_INSTRUCTIONS, PROMPT_VARIABLES } from './prompt.js';
import { dependabotCsv, snykCsv, toConfluenceStorage, toCsv, toHtml, toMarkdown } from './render.js';
import { DEFAULT_SNYK_REPORT_URL, DEFAULT_SNYK_TARGETS, type MonitoringConfig, monitoring, reportMeta } from './service.js';
import { RANGES, type Range, type ServicesConfig, servicesHealth } from './services.js';

const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];

function fail(status: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: status });
}

const FORMATS: Record<string, { ext: string; type: string }> = {
  md: { ext: 'md', type: 'text/markdown; charset=utf-8' },
  html: { ext: 'html', type: 'text/html; charset=utf-8' },
  json: { ext: 'json', type: 'application/json; charset=utf-8' },
  csv: { ext: 'csv', type: 'text/csv; charset=utf-8' },
  'dependabot-csv': { ext: 'dependabot.csv', type: 'text/csv; charset=utf-8' },
  'snyk-csv': { ext: 'snyk.csv', type: 'text/csv; charset=utf-8' },
  confluence: { ext: 'confluence.xml', type: 'application/xml; charset=utf-8' },
};

export function registerMonitoringRoutes(app: FastifyInstance): void {
  app.get('/api/monitoring', async () => {
    const reports = monitoring.list(1);
    return {
      config: monitoring.config() ?? null,
      defaults: { snykTargets: DEFAULT_SNYK_TARGETS, snykReportUrl: DEFAULT_SNYK_REPORT_URL },
      datadogServer: monitoring.datadogServer() ?? null,
      nextRunAt: monitoring.nextRunAt() ?? null,
      latest: reports[0] ?? null,
    };
  });

  app.get('/api/monitoring/catalog', async (req) => {
    const refresh = !!(req.query as Record<string, string>).refresh;
    const cached = monitoring.catalog();
    if (cached && !refresh) {
      return cached;
    }
    try {
      return await monitoring.refreshCatalog();
    } catch (e) {
      throw fail(502, errorMessage(e));
    }
  });

  app.put('/api/monitoring/config', async (req) => {
    try {
      return monitoring.saveConfig((req.body ?? {}) as Partial<MonitoringConfig>);
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.get('/api/monitoring/instructions', async () => ({
    ...monitoring.instructions(),
    builtin: DEFAULT_MONITORING_INSTRUCTIONS,
    variables: PROMPT_VARIABLES,
  }));

  app.put('/api/monitoring/instructions', async (req) => {
    const template = (req.body as { template?: unknown } | undefined)?.template;
    if (template !== undefined && (typeof template !== 'string' || template.length > 100_000)) {
      throw fail(400, 'template must be a string of at most 100000 characters');
    }
    try {
      return monitoring.saveInstructions(template);
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.post('/api/monitoring/instructions/preview', async (req) => {
    const template = (req.body as { template?: unknown } | undefined)?.template;
    if (typeof template !== 'string' || template.length > 100_000) {
      throw fail(400, 'template must be a string of at most 100000 characters');
    }
    try {
      return { prompt: monitoring.previewInstructions(template) };
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.get('/api/monitoring/services/config', async () => {
    const daily = monitoring.config();

    return { config: servicesHealth.config() ?? null, suggested: daily ? { services: daily.services, envs: daily.envs } : null };
  });

  app.put('/api/monitoring/services/config', async (req) => {
    try {
      return servicesHealth.saveConfig((req.body ?? {}) as Partial<ServicesConfig>);
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.get('/api/monitoring/services', async (req) => {
    const q = req.query as Record<string, string>;
    const range = (q.range && q.range in RANGES ? q.range : '1d') as Range;
    try {
      return await servicesHealth.view(range, q.refresh === '1');
    } catch (e) {
      throw fail(502, errorMessage(e));
    }
  });

  app.get('/api/monitoring/preflight', async () => {
    const config = monitoring.config();
    if (!config) {
      throw fail(400, 'Configure the monitoring first.');
    }
    return monitoring.preflight(config);
  });

  app.post('/api/monitoring/run', async (req) => {
    try {
      return monitoring.start('manual', !!(req.body as { force?: boolean } | undefined)?.force);
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.get('/api/monitoring/reports', async (req) => monitoring.list(Math.min(500, Number((req.query as Record<string, string>).limit ?? 100))));

  app.get('/api/monitoring/reports/:id', async (req) => {
    const rec = monitoring.get(param(req, 'id'));
    if (!rec) {
      throw fail(404, 'Report not found');
    }
    return rec;
  });

  app.post('/api/monitoring/reports/:id/continue', async (req) => {
    try {
      return monitoring.continue(param(req, 'id'), !!(req.body as { force?: boolean } | undefined)?.force);
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });

  app.post('/api/monitoring/reports/:id/cancel', async (req) => {
    await monitoring.cancel(param(req, 'id'));
    return { ok: true };
  });

  app.delete('/api/monitoring/reports/:id', async (req) => {
    monitoring.delete(param(req, 'id'));
    return { ok: true };
  });

  app.get('/api/monitoring/reports/:id/export', async (req, reply) => {
    const rec = monitoring.get(param(req, 'id'));
    if (!rec?.report) {
      throw fail(404, 'No report content');
    }
    const format = String((req.query as Record<string, string>).format ?? 'md');
    const f = FORMATS[format];
    if (!f) {
      throw fail(400, 'Unknown format');
    }
    const meta = reportMeta(rec);
    const body =
      format === 'md'
        ? toMarkdown(rec.report, meta)
        : format === 'html'
          ? toHtml(rec.report, meta)
          : format === 'csv'
            ? toCsv(rec.report)
            : format === 'dependabot-csv'
              ? dependabotCsv(rec.report)
              : format === 'snyk-csv'
                ? snykCsv(rec.report)
                : format === 'confluence'
                  ? toConfluenceStorage(rec.report, meta)
                  : JSON.stringify({ ...meta, ...rec.report }, null, 2);
    const name = `monitoring-${rec.windowTo.slice(0, 10)}.${f.ext}`;
    return reply.header('Content-Type', f.type).header('Content-Disposition', `attachment; filename="${name}"`).send(body);
  });

  app.post('/api/monitoring/reports/:id/findings/:fid/fix', async (req) => {
    try {
      const run = await monitoring.delegateFix(param(req, 'id'), param(req, 'fid'), (req.body as { repo?: string } | undefined)?.repo);
      return run.snapshot();
    } catch (e) {
      throw fail(400, errorMessage(e));
    }
  });
}
