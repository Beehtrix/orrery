import type { FastifyInstance, FastifyRequest } from 'fastify';
import { fail } from './errors.js';
import { rabbitmq } from './service.js';
import type { RabbitConnection } from './types.js';

const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];
const query = (req: FastifyRequest, name: string): string => {
  const value = (req.query as Record<string, string | undefined>)[name];
  if (typeof value !== 'string' || !value) {
    throw fail(400, `${name} is required`);
  }
  return value;
};

interface TapBody {
  vhost?: string;
  queue?: string;
}

function tapTarget(req: FastifyRequest): { vhost: string; queue: string } {
  const b = (req.body ?? {}) as TapBody;
  if (typeof b.vhost !== 'string' || typeof b.queue !== 'string' || !b.queue) {
    throw fail(400, 'vhost and queue are required');
  }
  return { vhost: b.vhost, queue: b.queue };
}

export function registerRabbitRoutes(app: FastifyInstance): void {
  const base = '/api/rabbitmq/connections';

  app.get(base, async () => rabbitmq.list());
  app.post(base, async (req) => rabbitmq.save((req.body ?? {}) as Partial<RabbitConnection> & { password?: string }));
  app.get(`${base}/:id`, async (req) => rabbitmq.get(param(req, 'id')));
  app.put(`${base}/:id`, async (req) => rabbitmq.save((req.body ?? {}) as Partial<RabbitConnection> & { password?: string }, param(req, 'id')));
  app.delete(`${base}/:id`, async (req) => {
    await rabbitmq.remove(param(req, 'id'));
    return { ok: true };
  });

  app.post(`${base}/:id/start`, async (req) => rabbitmq.start(param(req, 'id')));
  app.post(`${base}/:id/stop`, async (req) => rabbitmq.stop(param(req, 'id')));
  app.get(`${base}/:id/logs`, async (req) => ({ lines: rabbitmq.logs(param(req, 'id')) }));

  app.get(`${base}/:id/vhosts`, async (req) => rabbitmq.browse(() => rabbitmq.client(param(req, 'id')).vhosts()));
  app.get(`${base}/:id/queues`, async (req) => rabbitmq.browse(() => rabbitmq.client(param(req, 'id')).queues(query(req, 'vhost'))));
  app.get(`${base}/:id/exchanges`, async (req) => rabbitmq.browse(() => rabbitmq.client(param(req, 'id')).exchanges(query(req, 'vhost'))));

  app.get(`${base}/:id/taps`, async (req) => rabbitmq.activeTaps(param(req, 'id')));
  app.get(`${base}/:id/tap`, async (req) => rabbitmq.snapshot(param(req, 'id'), query(req, 'vhost'), query(req, 'queue')));
  app.post(`${base}/:id/tap/start`, async (req) => {
    const t = tapTarget(req);
    await rabbitmq.startTap(param(req, 'id'), t.vhost, t.queue);
    return rabbitmq.snapshot(param(req, 'id'), t.vhost, t.queue);
  });
  app.post(`${base}/:id/tap/stop`, async (req) => {
    const t = tapTarget(req);
    await rabbitmq.stopTap(param(req, 'id'), t.vhost, t.queue);
    return { ok: true };
  });
  app.post(`${base}/:id/tap/clear`, async (req) => {
    const t = tapTarget(req);
    rabbitmq.clearTap(param(req, 'id'), t.vhost, t.queue);
    return { ok: true };
  });

  app.post(`${base}/:id/publish`, async (req) => {
    const b = (req.body ?? {}) as {
      vhost?: string;
      exchange?: string;
      routingKey?: string;
      payload?: string;
      contentType?: string;
      headers?: Record<string, unknown>;
    };
    if (typeof b.vhost !== 'string') {
      throw fail(400, 'vhost is required');
    }
    const properties: Record<string, unknown> = {};
    if (b.contentType?.trim()) {
      properties.content_type = b.contentType.trim();
    }
    if (b.headers !== undefined) {
      if (typeof b.headers !== 'object' || b.headers === null || Array.isArray(b.headers)) {
        throw fail(400, 'Headers must be a JSON object.');
      }
      if (Object.keys(b.headers).length > 0) {
        properties.headers = b.headers;
      }
    }
    return rabbitmq.publish(param(req, 'id'), b.vhost, (b.exchange ?? '').trim(), (b.routingKey ?? '').trim(), String(b.payload ?? ''), properties);
  });
}
