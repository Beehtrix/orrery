import { publishLocal } from '../api';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const ago = (ms: number): number => Date.now() - ms;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let counter = 0;
export const newId = (prefix = 'demo'): string => `${prefix}-${Date.now().toString(36)}-${(++counter).toString(36)}`;

/** Publishes a server-style event to the open pages. */
export function emit(topic: string, data: unknown = {}): void {
  publishLocal({ topic, data });
}

/** Shows a browser notification the same way the server's `notify` does. */
export function notify(n: {
  kind: 'agentInput' | 'prReady' | 'deployment' | 'flow' | 'dependabot' | 'review' | 'update';
  title: string;
  body: string;
  link: string;
  tag: string;
}): void {
  emit('notify', n);
}

export const clone = <T>(v: T): T => structuredClone(v);
