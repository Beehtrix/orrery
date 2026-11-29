import { createHmac } from 'node:crypto';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { secrets, settings } from './settings.js';
import type { TestEnvironment, TestPortal } from './runs/prompts.js';

/** A vendor portal account the tester signs in to, to confirm end-to-end results (for example Partner Center on the UK instance). */
export interface VendorPortal {
  id: string;
  name: string;
  vendor: string;
  instance: string;
  url: string;
  username: string;
  environments: TestEnvironment[];
  notes: string;
}

export interface VendorPortalView extends VendorPortal {
  passwordSet: boolean;
  totpSet: boolean;
}

const KEY = 'tests.portals';
const ENVIRONMENTS: TestEnvironment[] = ['dev', 'staging', 'local'];

export const portalSecretsFile = (): string => path.join(paths.data, 'playwright-secrets.env');

/** Name the agent types in the password field; the browser server replaces it with the value and masks it in its output. */
export function passwordSecretName(id: string): string {
  return `PORTAL_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PASSWORD`;
}

export function listPortals(): VendorPortal[] {
  return settings.get<VendorPortal[]>(KEY, []);
}

export function portalsView(): VendorPortalView[] {
  return listPortals().map((p) => ({ ...p, passwordSet: secrets.has(`portal.${p.id}.password`), totpSet: secrets.has(`portal.${p.id}.totp`) }));
}

export function portalsFor(environment: TestEnvironment): VendorPortalView[] {
  return portalsView().filter((p) => p.environments.includes(environment));
}

export function testPortalsFor(environment: TestEnvironment): TestPortal[] {
  return portalsFor(environment).map(({ passwordSet, totpSet, environments: _e, ...p }) => ({
    ...p,
    passwordSecret: passwordSet ? passwordSecretName(p.id) : undefined,
    mfa: totpSet,
  }));
}

/** Validates portals without storing anything; throws with a message for the user. */
export function normalizePortals(input: Partial<VendorPortal>[]): VendorPortal[] {
  const next: VendorPortal[] = input.map((p) => {
    const name = String(p.name ?? '').trim();
    const url = String(p.url ?? '').trim();
    if (!name) {
      throw new Error('Each portal needs a name.');
    }
    if (!/^https:\/\//i.test(url)) {
      throw new Error(`${name}: the sign-in URL must use https.`);
    }
    const id = String(p.id || name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
    return {
      id,
      name: name.slice(0, 100),
      vendor: String(p.vendor ?? '')
        .trim()
        .slice(0, 50),
      instance: String(p.instance ?? '')
        .trim()
        .slice(0, 20),
      url,
      username: String(p.username ?? '')
        .trim()
        .slice(0, 200),
      environments: (p.environments ?? []).filter((e): e is TestEnvironment => ENVIRONMENTS.includes(e)),
      notes: String(p.notes ?? '').slice(0, 2000),
    };
  });
  if (new Set(next.map((p) => p.id)).size !== next.length) {
    throw new Error('Two portals have the same name.');
  }

  return next;
}

export function checkTotpSeed(name: string, seed: string | undefined): void {
  if (seed && !/^[A-Z2-7]+=*$/.test(seed)) {
    throw new Error(`${name}: the authenticator key must be base32 (letters A-Z and digits 2-7).`);
  }
}

export function savePortals(input: (Partial<VendorPortal> & { password?: string; totpSecret?: string })[]): void {
  const next = normalizePortals(input);
  const seeds = input.map((p) => p.totpSecret?.replace(/\s+/g, '').toUpperCase());
  seeds.forEach((seed, i) => checkTotpSeed(next[i].name, seed));
  for (const [i, p] of input.entries()) {
    const id = next[i].id;
    if (p.password !== undefined) {
      secrets.set(`portal.${id}.password`, p.password || undefined);
    }
    if (seeds[i] !== undefined) {
      secrets.set(`portal.${id}.totp`, seeds[i] || undefined);
    }
  }
  for (const old of listPortals().filter((o) => !next.some((p) => p.id === o.id))) {
    secrets.set(`portal.${old.id}.password`, undefined);
    secrets.set(`portal.${old.id}.totp`, undefined);
  }
  settings.set(KEY, next);
  writePortalSecrets();
}

function dotenvValue(value: string): string {
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  if (!value.includes('"') && !value.includes('\\') && !value.includes('$')) {
    return `"${value}"`;
  }
  return `\`${value}\``;
}

/** Writes the passwords for the Playwright MCP server (`PLAYWRIGHT_MCP_SECRETS_FILE`); it reads them when it starts. */
export function writePortalSecrets(): void {
  const lines = listPortals()
    .map((p) => [passwordSecretName(p.id), secrets.get(`portal.${p.id}.password`)] as const)
    .filter((e): e is readonly [string, string] => !!e[1])
    .map(([k, v]) => `${k}=${dotenvValue(v)}`);
  const file = portalSecretsFile();
  if (!lines.length) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of input.replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 code (SHA-1, 6 digits, 30 s), what Microsoft Authenticator shows for an account added with a key. */
export function totp(seed: string, now = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const hmac = createHmac('sha1', base32Decode(seed)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

export function portalMfaCode(id: string): string {
  const seed = secrets.get(`portal.${id}.totp`);
  if (!seed) {
    throw new Error(`No authenticator key is configured for portal "${id}". Ask the human with ask_human.`);
  }
  return totp(seed);
}
