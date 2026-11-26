import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { one, run } from './db.js';
import { settings } from './settings.js';
import { isInternalCall } from './worker.js';

const COOKIE = 'orrery_session';
const SESSION_MS = 7 * 24 * 3600 * 1000;
const PUBLIC_PATHS = ['/api/health', '/api/auth/state', '/api/auth/login', '/api/auth/setup', '/oauth/callback'];

const hashToken = (t: string): string => createHash('sha256').update(t).digest('hex');

// Requests the app makes to itself with app.inject (chat tools); the token never leaves the process.
const IN_PROCESS_HEADER = 'x-orrery-in-process';
const inProcessToken = randomBytes(32).toString('hex');

export function inProcessHeaders(): Record<string, string> {
  return { [IN_PROCESS_HEADER]: inProcessToken };
}

function isInProcessCall(header: string | string[] | undefined): boolean {
  return typeof header === 'string' && header.length === inProcessToken.length && timingSafeEqual(Buffer.from(header), Buffer.from(inProcessToken));
}

export function passphraseSet(): boolean {
  return settings.get<string | null>('auth.passphrase', null) !== null;
}

export function setPassphrase(passphrase: string): void {
  if (passphrase.length < 8) {
    throw new Error('Use at least 8 characters.');
  }
  const salt = randomBytes(16);
  settings.set('auth.passphrase', `${salt.toString('hex')}:${scryptSync(passphrase, salt, 64).toString('hex')}`);
  run('DELETE FROM sessions');
}

export function verifyPassphrase(passphrase: string): boolean {
  const stored = settings.get<string | null>('auth.passphrase', null);
  if (!stored) {
    return false;
  }
  const [salt, hash] = stored.split(':');
  const actual = scryptSync(passphrase, Buffer.from(salt, 'hex'), 64);
  const expected = Buffer.from(hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createSession(reply: FastifyReply): void {
  const token = randomBytes(32).toString('hex');
  run('INSERT INTO sessions(token_hash, expires_at) VALUES(?, ?)', hashToken(token), Date.now() + SESSION_MS);
  reply.header('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
}

export function destroySession(req: FastifyRequest, reply: FastifyReply): void {
  const token = readCookie(req);
  if (token) {
    run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
  }
  reply.header('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function readCookie(req: FastifyRequest): string | undefined {
  const header = req.headers.cookie ?? '';
  const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`).exec(header);
  return match?.[1];
}

export function isAuthenticated(req: FastifyRequest): boolean {
  if (config.authDisabled || !passphraseSet()) {
    return true;
  }
  const token = readCookie(req);
  if (!token) {
    return false;
  }
  const row = one<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE token_hash = ?', hashToken(token));
  return row !== undefined && row.expires_at > Date.now();
}

/** Guards /api routes; the MCP gateway and bridge use their own bearer tokens. */
export async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const url = req.url.split('?')[0];
  if (!url.startsWith('/api/') || PUBLIC_PATHS.includes(url) || isInternalCall(req.headers['x-internal-token']) || isInProcessCall(req.headers[IN_PROCESS_HEADER])) {
    return;
  }
  if (!isAuthenticated(req)) {
    await reply.code(401).send({ error: 'Sign in required' });
    return;
  }
  // State-changing calls must be JSON, which a cross-site form post cannot send without CORS.
  if (!['GET', 'HEAD'].includes(req.method) && req.body !== undefined && !String(req.headers['content-type'] ?? '').includes('application/json')) {
    await reply.code(415).send({ error: 'JSON body required' });
  }
}
