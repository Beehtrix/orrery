import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

let key: Buffer | undefined;

/** Loads the AES-256 key from ORRERY_MASTER_KEY, or from (or into) a key file on the data volume. */
export function initVault(keyFile: string, envKey?: string): void {
  if (envKey) {
    key = createHash('sha256').update(envKey).digest();
    return;
  }
  if (existsSync(keyFile)) {
    key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
    return;
  }
  mkdirSync(path.dirname(keyFile), { recursive: true });
  key = randomBytes(32);
  writeFileSync(keyFile, key.toString('base64'), { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // Not supported on every file system.
  }
}

function requireKey(): Buffer {
  if (!key) {
    throw new Error('Vault not initialized');
  }
  return key;
}

/** Stable secret for in-app callers (same value in every process that shares the data volume). */
export function deriveToken(label: string): string {
  return createHmac('sha256', requireKey()).update(`orrery:${label}`).digest('hex');
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')}`;
}

export function decrypt(blob: string): string {
  if (!blob.startsWith('v1:')) {
    throw new Error('Unknown secret format');
  }
  const raw = Buffer.from(blob.slice(3), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', requireKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
