import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errorMessage } from '../util.js';
import type { DeployEnv } from './ado.js';
import { releases } from './releases.js';
import { approvalWarning, deployments } from './service.js';

const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];

function fail(status: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: status });
}

const toEnv = (value: unknown): DeployEnv => {
  if (value !== 'stg' && value !== 'prd') {
    throw fail(400, 'env must be stg or prd');
  }
  return value;
};

const wrap = async <T>(status: number, fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw fail((e as { statusCode?: number }).statusCode ?? status, errorMessage(e));
  }
};

const view = async (d: ReturnType<typeof deployments.get> & object) => ({
  ...d,
  warning: approvalWarning(d),
  draft: await deployments.draft(d),
  argocd: deployments.argocdLinks(d),
});

export function registerDeployRoutes(app: FastifyInstance): void {
  app.get('/api/deploy/config', async () => deployments.configView());

  app.put('/api/deploy/config', async (req) => wrap(400, () => deployments.saveConfig((req.body ?? {}) as Parameters<typeof deployments.saveConfig>[0])));

  app.get('/api/deploy/analyze', async (req) => {
    const q = req.query as Record<string, string>;
    const id = Number(q.workItemId);
    if (!Number.isInteger(id) || id <= 0) {
      throw fail(400, 'workItemId is required');
    }
    return wrap(502, () => deployments.analyze(id, toEnv(q.env)));
  });

  app.get('/api/releases', async (req) => {
    const q = req.query as Record<string, string>;
    const ids = String(q.ids ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);
    return releases.peek(ids, q.refresh === '1');
  });

  app.get('/api/deploy/components', async (req) => wrap(502, () => deployments.components(toEnv((req.query as Record<string, string>).env))));

  app.get('/api/deploy/components/:name', async (req) => wrap(502, () => deployments.componentState(param(req, 'name'))));

  app.get('/api/deploy', async () => ({ items: await Promise.all(deployments.list().map(view)) }));

  app.get('/api/deploy/:id', async (req) => {
    const d = deployments.get(param(req, 'id'));
    if (!d) {
      throw fail(404, 'Deployment not found');
    }
    return view(d);
  });

  app.post('/api/deploy', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.component !== 'string' || !b.component) {
      throw fail(400, 'component is required');
    }
    return wrap(502, async () =>
      view(
        await deployments.start({
          env: toEnv(b.env),
          component: b.component as string,
          workItemId: typeof b.workItemId === 'number' ? b.workItemId : undefined,
          workItemTitle: typeof b.workItemTitle === 'string' ? b.workItemTitle : undefined,
          taskTag: typeof b.taskTag === 'string' ? b.taskTag : undefined,
          repo: typeof b.repo === 'string' ? b.repo : undefined,
          remember: b.remember === true,
          area: typeof b.area === 'string' ? b.area : undefined,
        }),
      ),
    );
  });

  app.post('/api/deploy/:id/refresh', async (req) => wrap(502, async () => view(await deployments.refresh(param(req, 'id')))));

  // A release started outside the app: preview it from its link, then track it.
  app.get('/api/deploy/inspect', async (req) => {
    const url = String((req.query as Record<string, string>).url ?? '').trim();
    if (!url) {
      throw fail(400, 'url is required');
    }
    return wrap(400, () => deployments.inspect(url.slice(0, 2000)));
  });

  app.post('/api/deploy/watch', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.url !== 'string' || !b.url.trim()) {
      throw fail(400, 'url is required');
    }
    return wrap(400, async () => {
      const r = await deployments.watch({
        url: b.url as string,
        workItemId: typeof b.workItemId === 'number' ? b.workItemId : undefined,
        workItemTitle: typeof b.workItemTitle === 'string' ? b.workItemTitle : undefined,
        area: typeof b.area === 'string' ? b.area : undefined,
      });
      return { existing: r.existing, deployment: await view(r.deployment) };
    });
  });

  app.post('/api/deploy/:id/merge', async (req) => {
    const bypass = ((req.body ?? {}) as { bypass?: boolean }).bypass === true;
    return wrap(502, async () => view(await deployments.merge(param(req, 'id'), bypass)));
  });

  app.post('/api/deploy/:id/cancel', async (req) => wrap(400, () => view(deployments.cancel(param(req, 'id')))));

  app.put('/api/deploy/:id/announcement', async (req) =>
    wrap(400, async () => view(await deployments.holdAnnouncement(param(req, 'id'), (req.body ?? {}) as { title?: string; text?: string }))),
  );

  app.post('/api/deploy/:id/announcement/skip', async (req) => wrap(400, () => view(deployments.skipAnnouncement(param(req, 'id')))));

  app.post('/api/deploy/:id/announcement/send', async (req) =>
    wrap(502, async () => view(await deployments.sendAnnouncement(param(req, 'id'), (req.body ?? {}) as { title?: string; text?: string }))),
  );
}
