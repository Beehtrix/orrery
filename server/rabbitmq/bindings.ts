import type { ManagementBinding, TapBinding } from './types.js';

/** Converts a queue's bindings into tap-queue bindings; the default exchange has no bindable equivalent. */
export function toTapBindings(bindings: ManagementBinding[]): TapBinding[] {
  const seen = new Set<string>();
  const result: TapBinding[] = [];
  for (const b of bindings) {
    if (b.source === '') {
      continue;
    }
    const args = b.arguments ?? {};
    const key = JSON.stringify([b.source, b.routing_key, args]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ exchange: b.source, routingKey: b.routing_key, args });
  }
  return result;
}
