import { randomUUID } from 'node:crypto';
import { secrets, settings } from '../settings.js';
import { fail } from './errors.js';
import type { RabbitConnection } from './types.js';

const KEY = 'rabbitmq.connections';
const passwordKey = (id: string): string => `rabbitmq.password.${id}`;

export function listConnections(): RabbitConnection[] {
  return settings.get<RabbitConnection[]>(KEY, []);
}

export function getConnection(id: string): RabbitConnection {
  const conn = listConnections().find((c) => c.id === id);
  if (!conn) {
    throw fail(404, 'Unknown connection');
  }
  return conn;
}

export function connectionPassword(id: string): string | undefined {
  return secrets.get(passwordKey(id));
}

export function passwordSet(id: string): boolean {
  return secrets.has(passwordKey(id));
}

const port = (value: unknown, label: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw fail(400, `${label} must be a port between 1 and 65535.`);
  }
  return n;
};

/** Validates a connection without storing it (no id). */
export function normalizeConnection(input: Partial<RabbitConnection>): Omit<RabbitConnection, 'id'> {
  const name = String(input.name ?? '').trim();
  const host = String(input.host ?? '').trim();
  const username = String(input.username ?? '').trim();
  if (!name || name.length > 80) {
    throw fail(400, 'Name is required (max 80 characters).');
  }
  if (!/^[A-Za-z0-9._-]{1,253}$/.test(host)) {
    throw fail(400, 'Host must be a host name or IPv4 address.');
  }
  if (!username || username.length > 200) {
    throw fail(400, 'Username is required.');
  }
  const commands = String(input.forward?.commands ?? '').replace(/\r\n/g, '\n');
  const forwardEnabled = !!input.forward?.enabled;
  if (forwardEnabled && !commands.trim()) {
    throw fail(400, 'Enter the commands that open the port-forward, or turn it off.');
  }
  if (commands.length > 20_000) {
    throw fail(400, 'The commands are too long.');
  }

  return {
    name,
    host,
    mgmtPort: port(input.mgmtPort, 'Management port'),
    amqpPort: port(input.amqpPort, 'AMQP port'),
    username,
    tls: !!input.tls,
    forward: { enabled: forwardEnabled, commands },
  };
}

/** Validates the input and stores it; an empty password keeps the stored one. */
export function saveConnection(input: Partial<RabbitConnection> & { password?: string }, id?: string): RabbitConnection {
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length > 500) {
    throw fail(400, 'Password is too long.');
  }
  const conn: RabbitConnection = { ...normalizeConnection(input), id: id ?? randomUUID() };
  if (!id && !password) {
    throw fail(400, 'Password is required.');
  }
  const all = listConnections();
  const idx = all.findIndex((c) => c.id === conn.id);
  if (id && idx < 0) {
    throw fail(404, 'Unknown connection');
  }
  if (idx >= 0) {
    all[idx] = conn;
  } else {
    all.push(conn);
  }
  settings.set(KEY, all);
  if (password) {
    secrets.set(passwordKey(conn.id), password);
  }
  return conn;
}

export function deleteConnection(id: string): void {
  settings.set(
    KEY,
    listConnections().filter((c) => c.id !== id),
  );
  secrets.set(passwordKey(id), undefined);
}
