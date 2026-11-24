import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';

/** Set by scripts/dev-server.mjs: several app processes run side by side and a new one takes over on each rebuild. */
export const supervised = process.env.ORRERY_SUPERVISED === '1' && typeof process.send === 'function';

const internalToken = process.env.ORRERY_INTERNAL_TOKEN ?? '';

/** The app process driving a run. */
export interface RunOwner {
  pid: number;
  port: number;
  host: string;
}

export function selfOwner(port: number): RunOwner {
  return { pid: process.pid, port, host: os.hostname() };
}

/** True when another live app process in this container still drives the run. */
export function ownedByOther(owner: RunOwner | undefined): boolean {
  if (!owner || owner.pid === process.pid || owner.host !== os.hostname()) {
    return false;
  }
  try {
    process.kill(owner.pid, 0);
  } catch {
    return false;
  }
  try {
    return readFileSync(`/proc/${owner.pid}/cmdline`, 'utf8').includes('index.js');
  } catch {
    return true;
  }
}

export function notifySupervisor(message: { type: 'ready' } | { type: 'runs'; active: string[] }): void {
  if (supervised) {
    process.send!(message);
  }
}

export function onDrain(handler: () => void): void {
  if (supervised) {
    process.on('message', (m: { type?: string }) => {
      if (m?.type === 'drain') {
        handler();
      }
    });
  }
}

/** Calls between app processes (a newer one stopping a run an older one drives). */
export function internalHeaders(): Record<string, string> {
  return internalToken ? { 'x-internal-token': internalToken } : {};
}

export function isInternalCall(header: string | string[] | undefined): boolean {
  if (!internalToken || typeof header !== 'string' || header.length !== internalToken.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(header), Buffer.from(internalToken));
}
