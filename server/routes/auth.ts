import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createSession,
  destroySession,
  isAuthenticated,
  passphraseSet,
  setPassphrase,
  verifyPassphrase,
  loginFailed,
  loginSucceeded,
  loginWaitSeconds,
  setupRequired,
} from '../auth.js';
import { config } from '../config.js';
import { type AppEvent, bus, notify } from '../events.js';
import { settings } from '../settings.js';
import { str } from '../validate.js';
import { HttpError, body } from '../http.js';

export function registerAuthRoutes(app: FastifyInstance): void {
  // ---------- health and auth ----------
  app.get('/api/health', async () => ({ ok: true, version: config.version }));

  app.get('/api/auth/state', async (req) => ({
    passphraseSet: passphraseSet(),
    authenticated: isAuthenticated(req),
    authDisabled: config.authDisabled,
    setupRequired: setupRequired(),
    setupCompleted: settings.get<boolean>('setup.completed', false),
  }));

  app.post('/api/auth/setup', async (req, reply) => {
    if (passphraseSet() && !isAuthenticated(req)) {
      throw new HttpError(403, 'A passphrase is already set');
    }
    setPassphrase(str(body<{ passphrase: string }>(req).passphrase, 'passphrase', 200));
    createSession(reply);
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const wait = loginWaitSeconds(req.ip);
    if (wait > 0) {
      void reply.header('Retry-After', String(wait));
      throw new HttpError(429, `Too many wrong passphrases. Try again in ${wait} seconds.`);
    }
    if (!verifyPassphrase(String(body<{ passphrase?: string }>(req).passphrase ?? ''))) {
      loginFailed(req.ip);
      throw new HttpError(401, 'Wrong passphrase');
    }
    loginSucceeded(req.ip);
    createSession(reply);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    destroySession(req, reply);
    return { ok: true };
  });

  // ---------- live events (SSE) ----------
  app.get('/api/events', (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const listener = (e: AppEvent): void => {
      reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    bus.on('event', listener);
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      bus.off('event', listener);
    });
  });

  app.post('/api/notifications/test', async (req, reply) => {
    const tag = (req.body as { tag?: unknown } | undefined)?.tag;
    if (typeof tag !== 'string' || !/^test-\d{1,20}$/.test(tag)) {
      return reply.code(400).send({ error: 'Invalid tag.' });
    }
    notify({ kind: 'agentInput', title: 'Orrery', body: 'Notifications work.', link: '/settings', tag });
    return { ok: true };
  });
}
