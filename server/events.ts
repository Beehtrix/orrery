import { EventEmitter } from 'node:events';

export interface AppEvent {
  topic: string;
  data: unknown;
}

class EventBus extends EventEmitter {
  publish(topic: string, data: unknown): void {
    this.emit('event', { topic, data } satisfies AppEvent);
  }
}

export const bus = new EventBus();
bus.setMaxListeners(200);

export type NotificationKind = 'agentInput' | 'prReady' | 'deployment' | 'flow' | 'dependabot' | 'review' | 'update' | 'e2e' | 'automation';

/** Browser notification; the UI filters by kind and opens `link` (an app hash path, or an https URL in a new tab) on click. */
export function notify(n: { kind: NotificationKind; title: string; body: string; link: string; tag: string }): void {
  bus.publish('notify', n);
}
