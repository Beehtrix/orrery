import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authHook, hostAllowed, loginFailed, loginSucceeded, loginWaitSeconds, setPassphrase, setupRequired } from '../server/auth';
import { openDb } from '../server/db';
import { initVault } from '../server/vault';

describe('host check', () => {
  it('accepts the names the app is reached by and refuses others (DNS rebinding)', () => {
    expect(hostAllowed('localhost:8090')).toBe(true);
    expect(hostAllowed('127.0.0.1:8080')).toBe(true);
    expect(hostAllowed('[::1]:8080')).toBe(true);
    expect(hostAllowed(undefined)).toBe(true);
    expect(hostAllowed('evil.example.com')).toBe(false);
    expect(hostAllowed('localhost.evil.example.com:8080')).toBe(false);
  });
});

describe('login throttle', () => {
  it('allows a few wrong passphrases, then makes the address wait longer each time', () => {
    const ip = '10.0.0.1';
    const now = 1_000_000;

    for (let i = 0; i < 5; i++) {
      loginFailed(ip, now);
    }
    expect(loginWaitSeconds(ip, now)).toBe(0);

    loginFailed(ip, now);
    expect(loginWaitSeconds(ip, now)).toBe(15);
    expect(loginWaitSeconds(ip, now + 16_000)).toBe(0);

    loginFailed(ip, now + 16_000);
    expect(loginWaitSeconds(ip, now + 16_000)).toBe(30);
  });

  it('forgets an address after a right passphrase and keeps others apart', () => {
    const now = 2_000_000;
    for (let i = 0; i < 6; i++) {
      loginFailed('10.0.0.2', now);
    }

    expect(loginWaitSeconds('10.0.0.3', now)).toBe(0);
    loginSucceeded('10.0.0.2');
    expect(loginWaitSeconds('10.0.0.2', now)).toBe(0);
  });
});

describe('API guard', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orrery-auth-'));
    initVault(path.join(dir, 'master.key'));
    openDb(path.join(dir, 'app.db'));
    app = Fastify();
    app.addHook('preHandler', authHook);
    app.get('/api/health', async () => ({ ok: true }));
    app.get('/api/things', async () => ({ things: [] }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves nothing but the health check and the sign-in endpoints until a passphrase is set', async () => {
    expect(setupRequired()).toBe(true);

    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    const things = await app.inject({ method: 'GET', url: '/api/things' });
    expect(things.statusCode).toBe(401);
    expect(things.json()).toEqual({ error: 'Set a passphrase first' });
  });

  it('asks for a session once a passphrase is set, and refuses unknown host names whatever the session', async () => {
    setPassphrase('correct horse battery');

    expect(setupRequired()).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/api/things' })).json()).toEqual({ error: 'Sign in required' });
    expect((await app.inject({ method: 'GET', url: '/api/things', headers: { host: 'evil.example.com' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example.com' } })).statusCode).toBe(403);
  });
});
