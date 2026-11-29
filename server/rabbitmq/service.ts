import { bus } from '../events.js';
import { toTapBindings } from './bindings.js';
import { fail } from './errors.js';
import { ForwardProcess, LOG_LINES, portOpen, waitForPort } from './forward.js';
import { ManagementClient, describeError } from './management.js';
import { formatPayload } from './payload.js';
import { TapSession } from './tap.js';
import { connectionPassword, deleteConnection, getConnection, listConnections, passwordSet, saveConnection } from './store.js';
import type { ConnectionState, MessageEntry, RabbitConnection, TapMessage, TapStatus } from './types.js';

const MAX_MESSAGES = 5000;
const START_TIMEOUT_MS = 120_000;
const FLUSH_MS = 150;

interface Runtime {
  state: ConnectionState;
  error?: string;
  version?: string;
  startedAt?: number;
  logs: string[];
  forward?: ForwardProcess;
  stopRequested: boolean;
}

interface Tap {
  connId: string;
  vhost: string;
  queue: string;
  status: TapStatus;
  text: string;
  messages: MessageEntry[];
  nextId: number;
  session?: TapSession;
  starting: boolean;
  batch: MessageEntry[];
  flushTimer?: NodeJS.Timeout;
}

export const tapKey = (connId: string, vhost: string, queue: string): string => `${connId}|${vhost}|${queue}`;

export interface ConnectionView extends RabbitConnection {
  passwordSet: boolean;
  state: ConnectionState;
  error?: string;
  version?: string;
  startedAt?: number;
}

const loopback = (host: string): boolean => ['localhost', '127.0.0.1', '::1'].includes(host);

class RabbitService {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly taps = new Map<string, Tap>();

  // ---------- connections ----------

  list(): ConnectionView[] {
    return listConnections().map((c) => this.view(c));
  }

  view(conn: RabbitConnection): ConnectionView {
    const rt = this.runtimes.get(conn.id);
    return {
      ...conn,
      passwordSet: passwordSet(conn.id),
      state: rt?.state ?? 'stopped',
      error: rt?.error,
      version: rt?.version,
      startedAt: rt?.startedAt,
    };
  }

  get(id: string): ConnectionView {
    return this.view(getConnection(id));
  }

  logs(id: string): string[] {
    getConnection(id);
    return this.runtimes.get(id)?.logs ?? [];
  }

  async save(input: Partial<RabbitConnection> & { password?: string }, id?: string): Promise<ConnectionView> {
    if (id) {
      getConnection(id);
      // Changed settings only apply to a fresh tunnel.
      await this.stop(id);
    }
    return this.view(saveConnection(input, id));
  }

  async remove(id: string): Promise<void> {
    getConnection(id);
    await this.stop(id);
    this.runtimes.delete(id);
    deleteConnection(id);
  }

  /** Returns right away; the tunnel and the broker check continue in the background and report through events. */
  start(id: string): ConnectionView {
    const conn = getConnection(id);
    const password = connectionPassword(id);
    if (!password) {
      throw fail(400, 'No password stored; edit the connection to set one.');
    }
    const existing = this.runtimes.get(id);
    if (existing && (existing.state === 'starting' || existing.state === 'running')) {
      return this.view(conn);
    }
    const rt: Runtime = { state: 'starting', logs: [], stopRequested: false };
    this.runtimes.set(id, rt);
    this.publishConnection(id, rt);
    void this.bringUp(conn, password, rt);
    return this.view(conn);
  }

  async stop(id: string): Promise<ConnectionView> {
    const conn = getConnection(id);
    const rt = this.runtimes.get(id);
    if (rt && rt.state !== 'stopped') {
      rt.stopRequested = true;
      await this.stopTaps(id);
      await rt.forward?.stop();
      rt.forward = undefined;
      rt.state = 'stopped';
      rt.error = undefined;
      rt.startedAt = undefined;
      this.publishConnection(id, rt);
    }
    return this.view(conn);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(listConnections().map((c) => this.stop(c.id)));
  }

  private async bringUp(conn: RabbitConnection, password: string, rt: Runtime): Promise<void> {
    try {
      if (conn.forward.enabled) {
        if (loopback(conn.host) && (await portOpen(conn.host, conn.mgmtPort))) {
          throw new Error(`Local port ${conn.mgmtPort} is already in use (another tunnel or a local RabbitMQ). Stop it or pick other local ports.`);
        }
        rt.forward = new ForwardProcess(
          conn.forward.commands,
          (line) => this.log(conn.id, rt, line),
          (code, signal) => this.onForwardExit(conn.id, rt, code, signal),
        );
        rt.forward.start();
      }
      const reachable = await waitForPort(conn.host, conn.mgmtPort, START_TIMEOUT_MS, () => rt.state !== 'starting');
      if (rt.state !== 'starting') {
        return;
      }
      if (!reachable) {
        throw new Error(
          `Nothing is listening on ${conn.host}:${conn.mgmtPort} after ${START_TIMEOUT_MS / 1000}s.${conn.forward.enabled ? ' Check the log of the commands.' : ''}`,
        );
      }
      const info = await new ManagementClient(conn, password).overview();
      if (rt.state !== 'starting') {
        return;
      }
      rt.version = info.rabbitmq_version;
      rt.startedAt = Date.now();
      rt.state = 'running';
      this.publishConnection(conn.id, rt);
    } catch (e) {
      await this.fail(conn.id, rt, describeError(e));
    }
  }

  private onForwardExit(id: string, rt: Runtime, code: number | null, signal: NodeJS.Signals | null): void {
    if (rt.stopRequested || rt.state === 'stopped' || rt.state === 'failed') {
      return;
    }
    this.log(id, rt, `[commands exited${code !== null ? ` with code ${code}` : ` on ${signal}`}]`);
    // Exit 0 can be a tunnel that daemonized itself; the port check decides.
    if (code === 0) {
      return;
    }
    void this.fail(id, rt, rt.state === 'running' ? 'The port-forward stopped.' : 'The commands failed before the broker became reachable. See the log.');
  }

  private async fail(id: string, rt: Runtime, message: string): Promise<void> {
    if (rt.state === 'failed' || rt.state === 'stopped') {
      return;
    }
    rt.state = 'failed';
    rt.error = message;
    rt.startedAt = undefined;
    this.publishConnection(id, rt);
    await this.stopTaps(id);
    await rt.forward?.stop();
    rt.forward = undefined;
  }

  private log(id: string, rt: Runtime, line: string): void {
    rt.logs.push(line);
    if (rt.logs.length > LOG_LINES) {
      rt.logs.splice(0, rt.logs.length - LOG_LINES);
    }
    bus.publish('rabbitmq.log', { id, line });
  }

  private publishConnection(id: string, rt: Runtime): void {
    bus.publish('rabbitmq.connection', { id, state: rt.state, error: rt.error });
  }

  // ---------- broker browsing ----------

  client(id: string): ManagementClient {
    const conn = getConnection(id);
    if (this.runtimes.get(id)?.state !== 'running') {
      throw fail(409, 'The connection is not started.');
    }
    const password = connectionPassword(id);
    if (!password) {
      throw fail(400, 'No password stored; edit the connection to set one.');
    }
    return new ManagementClient(conn, password);
  }

  async browse<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw (e as { statusCode?: number }).statusCode ? e : fail(502, describeError(e));
    }
  }

  async publish(
    id: string,
    vhost: string,
    exchange: string,
    routingKey: string,
    payload: string,
    properties: Record<string, unknown>,
  ): Promise<{ routed: boolean }> {
    const res = await this.browse(() => this.client(id).publish(vhost, exchange, routingKey, payload, properties));
    // The tap cannot see default-exchange traffic, so a message sent straight to the tapped queue is shown directly.
    const tap = this.taps.get(tapKey(id, vhost, routingKey));
    if (res.routed && exchange === '' && tap && (tap.status === 'listening' || tap.status === 'error')) {
      const { headers, ...rest } = properties as { headers?: Record<string, unknown> };
      this.addMessage(tap, {
        timestamp: Date.now(),
        exchange: '',
        routingKey,
        redelivered: false,
        properties: rest,
        headers: headers ?? {},
        body: Buffer.from(payload, 'utf8'),
      });
    }
    return res;
  }

  // ---------- queue taps ----------

  snapshot(id: string, vhost: string, queue: string) {
    const tap = this.taps.get(tapKey(id, vhost, queue));
    return { status: tap?.status ?? ('stopped' as TapStatus), text: tap?.text ?? 'Not listening', messages: tap?.messages ?? [] };
  }

  /** Lists queues that currently have a tap, so the UI can mark them. */
  activeTaps(id: string): { vhost: string; queue: string; status: TapStatus }[] {
    return [...this.taps.values()].filter((t) => t.connId === id && t.status !== 'stopped').map((t) => ({ vhost: t.vhost, queue: t.queue, status: t.status }));
  }

  async startTap(id: string, vhost: string, queue: string): Promise<void> {
    const client = this.client(id);
    const conn = getConnection(id);
    const password = connectionPassword(id)!;
    const key = tapKey(id, vhost, queue);
    const tap: Tap = this.taps.get(key) ?? { connId: id, vhost, queue, status: 'stopped', text: '', messages: [], nextId: 1, starting: false, batch: [] };
    if (tap.session || tap.starting) {
      return;
    }
    this.taps.set(key, tap);
    tap.starting = true;
    this.setTap(tap, 'connecting', 'Connecting...');
    // Live messages are held back until the existing ones are shown, to keep queue order.
    let pending: TapMessage[] | undefined = [];
    const errors: string[] = [];
    let tapQueue = '';
    let bindingCount = 0;
    try {
      const bindings = toTapBindings(await client.queueBindings(vhost, queue));
      bindingCount = bindings.length;
      const session: TapSession = new TapSession(conn, password, vhost, bindings, {
        onMessage: (m) => (pending ? pending.push(m) : this.addMessage(tap, m)),
        onClosed: (err) => {
          if (tap.session === session) {
            tap.session = undefined;
            this.setTap(tap, err ? 'error' : 'stopped', err ? `Connection lost: ${describeError(err)}` : 'Connection closed');
          }
        },
      });
      try {
        tapQueue = await session.start();
        tap.session = session;
      } catch (err) {
        errors.push(`Live updates unavailable: ${describeError(err)}`);
      }
    } catch (err) {
      errors.push(describeError(err));
    }

    tap.messages = [];
    tap.nextId = 1;
    this.setTap(tap, tap.status, tap.text, true);
    try {
      await this.loadBacklog(client, tap);
    } catch (err) {
      errors.push(`Could not read existing messages: ${describeError(err)}`);
    }
    const held = pending;
    pending = undefined;
    held.forEach((m) => this.addMessage(tap, m));
    tap.starting = false;
    if (errors.length > 0) {
      this.setTap(tap, 'error', errors.join('\n'));
    } else {
      this.setTap(tap, 'listening', `Listening on ${queue} via ${tapQueue} (${bindingCount} binding(s))`);
    }
  }

  async stopTap(id: string, vhost: string, queue: string): Promise<void> {
    const tap = this.taps.get(tapKey(id, vhost, queue));
    if (!tap) {
      return;
    }
    const session = tap.session;
    tap.session = undefined;
    await session?.stop();
    this.setTap(tap, 'stopped', 'Not listening');
  }

  clearTap(id: string, vhost: string, queue: string): void {
    const tap = this.taps.get(tapKey(id, vhost, queue));
    if (tap) {
      tap.messages = [];
      this.setTap(tap, tap.status, tap.text, true);
    }
  }

  private async stopTaps(id: string): Promise<void> {
    for (const [key, tap] of [...this.taps]) {
      if (tap.connId !== id) {
        continue;
      }
      const session = tap.session;
      tap.session = undefined;
      clearTimeout(tap.flushTimer);
      this.taps.delete(key);
      await session?.stop();
      bus.publish('rabbitmq.tap', { key, status: 'stopped', text: 'Not listening', reset: true });
    }
  }

  private async loadBacklog(client: ManagementClient, tap: Tap): Promise<void> {
    const count = Math.min(await client.readyCount(tap.vhost, tap.queue), MAX_MESSAGES);
    if (count === 0) {
      return;
    }
    for (const m of await client.peekMessages(tap.vhost, tap.queue, count)) {
      const { headers, ...properties } = m.properties;
      this.addMessage(tap, {
        timestamp: Date.now(),
        exchange: m.exchange,
        routingKey: m.routing_key,
        redelivered: m.redelivered,
        properties,
        headers: headers ?? {},
        body: Buffer.from(m.payload, 'base64'),
      });
    }
  }

  private addMessage(tap: Tap, m: TapMessage): void {
    const payload = formatPayload(m.body);
    const entry: MessageEntry = {
      id: tap.nextId++,
      timestamp: m.timestamp,
      exchange: m.exchange,
      routingKey: m.routingKey,
      redelivered: m.redelivered,
      size: m.body.length,
      properties: m.properties,
      headers: m.headers,
      format: payload.format,
      payload: payload.text,
    };
    tap.messages.push(entry);
    if (tap.messages.length > MAX_MESSAGES) {
      tap.messages.splice(0, tap.messages.length - MAX_MESSAGES);
    }
    tap.batch.push(entry);
    tap.flushTimer ??= setTimeout(() => {
      const entries = tap.batch;
      tap.batch = [];
      tap.flushTimer = undefined;
      bus.publish('rabbitmq.messages', { key: tapKey(tap.connId, tap.vhost, tap.queue), entries });
    }, FLUSH_MS);
  }

  private setTap(tap: Tap, status: TapStatus, text: string, reset = false): void {
    tap.status = status;
    tap.text = text;
    if (reset) {
      clearTimeout(tap.flushTimer);
      tap.flushTimer = undefined;
      tap.batch = [];
    }
    bus.publish('rabbitmq.tap', { key: tapKey(tap.connId, tap.vhost, tap.queue), status, text, reset });
  }
}

export const rabbitmq = new RabbitService();
