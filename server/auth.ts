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

const COOKIE_FLAGS = `HttpOnly; SameSite=Strict; Path=/${config.publicUrl.startsWith('https://') ? '; Secure' : ''}`;

export function createSession(reply: FastifyReply): void {
  const token = randomBytes(32).toString('hex');
  run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  run('INSERT INTO sessions(token_hash, expires_at) VALUES(?, ?)', hashToken(token), Date.now() + SESSION_MS);
  reply.header('Set-Cookie', `${COOKIE}=${token}; ${COOKIE_FLAGS}; Max-Age=${SESSION_MS / 1000}`);
}

export function destroySession(req: FastifyRequest, reply: FastifyReply): void {
  const token = readCookie(req);
  if (token) {
    run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token));
  }
  reply.header('Set-Cookie', `${COOKIE}=; ${COOKIE_FLAGS}; Max-Age=0`);
}

function readCookie(req: FastifyRequest): string | undefined {
  const header = req.headers.cookie ?? '';
  const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`).exec(header);
  return match?.[1];
}

/** The app has no session to check yet: a passphrase must be set before anything else is served (unless ORRERY_AUTH=none). */
export function setupRequired(): boolean {
  return !config.authDisabled && !passphraseSet();
}

export function isAuthenticated(req: FastifyRequest): boolean {
  if (config.authDisabled) {
    return true;
  }
  const token = readCookie(req);
  if (!token) {
    return false;
  }
  const row = one<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE token_hash = ?', hashToken(token));
  return row !== undefined && row.expires_at > Date.now();
}

// ---------- Host header ----------

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  return h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0];
}

const allowedHosts = new Set<string>([
  ...LOCAL_HOSTS,
  hostnameOf(new URL(config.publicUrl).host),
  ...(process.env.ORRERY_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
]);

/**
 * Browsers only send the app's own host names, so a page that rebinds its DNS name to this machine (DNS rebinding) is refused.
 * Set PUBLIC_URL, or ORRERY_ALLOWED_HOSTS (comma separated), when the app is reached under another name.
 */
export function hostAllowed(hostHeader: string | undefined): boolean {
  return !hostHeader || allowedHosts.has(hostnameOf(hostHeader));
}

// ---------- login throttle ----------

const FREE_ATTEMPTS = 5;
const MAX_LOCK_MS = 15 * 60_000;
const attempts = new Map<string, { failures: number; lockedUntil: number; last: number }>();

/** Seconds the address must wait before it may try the passphrase again; 0 when it may try now. */
export function loginWaitSeconds(ip: string, now = Date.now()): number {
  const a = attempts.get(ip);
  return a && a.lockedUntil > now ? Math.ceil((a.lockedUntil - now) / 1000) : 0;
}

export function loginFailed(ip: string, now = Date.now()): void {
  for (const [key, a] of attempts) {
    if (now - a.last > MAX_LOCK_MS * 2) {
      attempts.delete(key);
    }
  }
  const failures = (attempts.get(ip)?.failures ?? 0) + 1;
  const lock = failures > FREE_ATTEMPTS ? Math.min(MAX_LOCK_MS, 15_000 * 2 ** (failures - FREE_ATTEMPTS - 1)) : 0;
  attempts.set(ip, { failures, lockedUntil: now + lock, last: now });
}

export function loginSucceeded(ip: string): void {
  attempts.delete(ip);
}

/** Guards /api routes; the MCP gateway and bridge use their own bearer tokens. */
export async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const url = req.url.split('?')[0];
  if (!url.startsWith('/api/') || isInternalCall(req.headers['x-internal-token']) || isInProcessCall(req.headers[IN_PROCESS_HEADER])) {
    return;
  }
  if (!hostAllowed(req.headers.host)) {
    await reply.code(403).send({ error: 'Unknown host name. Set PUBLIC_URL or ORRERY_ALLOWED_HOSTS to the name you use.' });
    return;
  }
  if (PUBLIC_PATHS.includes(url)) {
    return;
  }
  if (!isAuthenticated(req)) {
    await reply.code(401).send({ error: setupRequired() ? 'Set a passphrase first' : 'Sign in required' });
    return;
  }
  // State-changing calls must be JSON, which a cross-site form post cannot send without CORS.
  if (!['GET', 'HEAD'].includes(req.method) && req.body !== undefined && !String(req.headers['content-type'] ?? '').includes('application/json')) {
    await reply.code(415).send({ error: 'JSON body required' });
  }
}
