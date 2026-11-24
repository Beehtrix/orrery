import type { ExchangeInfo, ManagementBinding, PeekedMessage, QueueInfo, RabbitConnection } from './types.js';

const enc = encodeURIComponent;

/** Node's connect failures are AggregateErrors with an empty message. */
export function describeError(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    return err.errors.map(describeError).join('; ');
  }
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    const cause = err.cause ? ` (${describeError(err.cause)})` : '';
    return `${err.message || code || err.name}${cause}`;
  }
  return String(err);
}

export class ManagementClient {
  constructor(
    private readonly conn: Pick<RabbitConnection, 'host' | 'mgmtPort' | 'username' | 'tls'>,
    private readonly password: string,
  ) {}

  /** Cheap authenticated call used to confirm the broker is reachable. */
  async overview(): Promise<{ rabbitmq_version?: string; cluster_name?: string }> {
    return this.get('/overview?columns=rabbitmq_version,cluster_name');
  }

  async vhosts(): Promise<string[]> {
    const list = await this.get<{ name: string }[]>('/vhosts');
    return list.map((v) => v.name).sort();
  }

  async queues(vhost: string): Promise<QueueInfo[]> {
    const list = await this.get<QueueInfo[]>(`/queues/${enc(vhost)}?columns=name,vhost,messages,consumers,state`);
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  async exchanges(vhost: string): Promise<ExchangeInfo[]> {
    const list = await this.get<ExchangeInfo[]>(`/exchanges/${enc(vhost)}?columns=name,vhost,type,durable,auto_delete`);
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  queueBindings(vhost: string, queue: string): Promise<ManagementBinding[]> {
    return this.get<ManagementBinding[]>(`/queues/${enc(vhost)}/${enc(queue)}/bindings`);
  }

  async readyCount(vhost: string, queue: string): Promise<number> {
    const q = await this.get<{ messages_ready?: number }>(`/queues/${enc(vhost)}/${enc(queue)}?columns=messages_ready`);
    return q.messages_ready ?? 0;
  }

  /** Reads up to `count` ready messages and requeues them without acknowledging (the broker flags them redelivered). */
  peekMessages(vhost: string, queue: string, count: number): Promise<PeekedMessage[]> {
    return this.send<PeekedMessage[]>('POST', `/queues/${enc(vhost)}/${enc(queue)}/get`, {
      count,
      ackmode: 'ack_requeue_true',
      encoding: 'base64',
    });
  }

  /** Publishes through the management API; an empty exchange means the default exchange. */
  publish(vhost: string, exchange: string, routingKey: string, payload: string, properties: Record<string, unknown>): Promise<{ routed: boolean }> {
    return this.send<{ routed: boolean }>('POST', `/exchanges/${enc(vhost)}/${enc(exchange || 'amq.default')}/publish`, {
      properties,
      routing_key: routingKey,
      payload,
      payload_encoding: 'string',
    });
  }

  private get<T>(path: string): Promise<T> {
    return this.send<T>('GET', path);
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const scheme = this.conn.tls ? 'https' : 'http';
    const auth = Buffer.from(`${this.conn.username}:${this.password}`).toString('base64');
    const res = await fetch(`${scheme}://${this.conn.host}:${this.conn.mgmtPort}/api${path}`, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Management API returned ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 500)}` : ''}`);
    }
    return (await res.json()) as T;
  }
}
