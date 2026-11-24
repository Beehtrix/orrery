import * as amqp from 'amqplib';
import type { RabbitConnection, TapBinding, TapMessage } from './types.js';

export interface TapHandlers {
  onMessage(message: TapMessage): void;
  /** Called when the session ends without stop() being requested. */
  onClosed(error?: Error): void;
}

/**
 * Receives copies of a queue's traffic through a private exclusive queue bound like the target queue.
 * The target queue is never consumed.
 */
export class TapSession {
  private connection?: amqp.ChannelModel;
  private channel?: amqp.Channel;
  private stopping = false;

  constructor(
    private readonly conn: Pick<RabbitConnection, 'host' | 'amqpPort' | 'username' | 'tls'>,
    private readonly password: string,
    private readonly vhost: string,
    private readonly bindings: TapBinding[],
    private readonly handlers: TapHandlers,
  ) {}

  /** Resolves with the name of the tap queue. */
  async start(): Promise<string> {
    if (this.bindings.length === 0) {
      throw new Error('The queue has no binding other than the default exchange, so there is nothing to tap.');
    }
    try {
      const connection = await amqp.connect({
        protocol: this.conn.tls ? 'amqps' : 'amqp',
        hostname: this.conn.host,
        port: this.conn.amqpPort,
        username: this.conn.username,
        password: this.password,
        vhost: this.vhost,
        heartbeat: 30,
      });
      this.connection = connection;
      connection.on('error', (err: Error) => this.closed(err));
      connection.on('close', () => this.closed());

      const channel = await connection.createChannel();
      this.channel = channel;
      channel.on('error', (err: Error) => this.closed(err));

      const tap = await channel.assertQueue('', { exclusive: true, autoDelete: true });
      for (const b of this.bindings) {
        await channel.bindQueue(tap.queue, b.exchange, b.routingKey, b.args);
      }
      await channel.consume(
        tap.queue,
        (msg) => {
          if (msg === null) {
            this.closed();
            return;
          }
          const { headers, ...properties } = msg.properties;
          this.handlers.onMessage({
            timestamp: Date.now(),
            exchange: msg.fields.exchange,
            routingKey: msg.fields.routingKey,
            redelivered: msg.fields.redelivered,
            properties,
            headers: headers ?? {},
            body: msg.content,
          });
        },
        // Only the private tap queue is auto-acked; the real queue is untouched.
        { noAck: true },
      );
      return tap.queue;
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const { channel, connection } = this;
    this.channel = undefined;
    this.connection = undefined;
    try {
      await channel?.close();
    } catch {
      // already closed
    }
    try {
      await connection?.close();
    } catch {
      // already closed
    }
  }

  private closed(error?: Error): void {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.channel = undefined;
    this.connection = undefined;
    this.handlers.onClosed(error);
  }
}
