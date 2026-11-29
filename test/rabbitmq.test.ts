import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { toTapBindings } from '../server/rabbitmq/bindings';
import { formatPayload, isBalancedXml } from '../server/rabbitmq/payload';
import { connectionPassword, deleteConnection, getConnection, listConnections, passwordSet, saveConnection } from '../server/rabbitmq/store';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-rmq-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

describe('formatPayload', () => {
  it('pretty-prints JSON', () => {
    expect(formatPayload(Buffer.from('{"a":1,"b":[2]}'))).toEqual({ format: 'json', text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}' });
  });

  it('treats broken JSON as text', () => {
    expect(formatPayload(Buffer.from('{"a":'))).toEqual({ format: 'text', text: '{"a":' });
  });

  it('formats well-formed XML and leaves malformed XML alone', () => {
    expect(formatPayload(Buffer.from('<a><b>1</b></a>')).format).toBe('xml');
    expect(formatPayload(Buffer.from('<a><b>1</a>'))).toEqual({ format: 'text', text: '<a><b>1</a>' });
  });

  it('hex-dumps non UTF-8 bytes', () => {
    const res = formatPayload(Buffer.from([0xff, 0xfe, 0x41]));
    expect(res.format).toBe('binary');
    expect(res.text).toContain('ff fe 41');
  });

  it('accepts self-closing tags, comments and declarations', () => {
    expect(isBalancedXml('<?xml version="1.0"?><!-- c --><a x="1"><b/></a>')).toBe(true);
  });
});

describe('toTapBindings', () => {
  it('drops the default exchange and duplicates', () => {
    const bindings = toTapBindings([
      { source: '', routing_key: 'q' },
      { source: 'orders', routing_key: 'created' },
      { source: 'orders', routing_key: 'created' },
      { source: 'orders', routing_key: 'created', arguments: { 'x-match': 'all' } },
    ]);
    expect(bindings).toEqual([
      { exchange: 'orders', routingKey: 'created', args: {} },
      { exchange: 'orders', routingKey: 'created', args: { 'x-match': 'all' } },
    ]);
  });
});

describe('connection store', () => {
  const input = {
    name: 'Staging',
    host: '127.0.0.1',
    mgmtPort: 15672,
    amqpPort: 5672,
    username: 'guest',
    password: 'pw',
    tls: false,
    forward: { enabled: false, commands: '' },
  };

  it('stores the password as a secret, not in the connection', () => {
    const conn = saveConnection(input);
    expect(JSON.stringify(getConnection(conn.id))).not.toContain('pw');
    expect(passwordSet(conn.id)).toBe(true);
    expect(connectionPassword(conn.id)).toBe('pw');
    deleteConnection(conn.id);
    expect(listConnections().find((c) => c.id === conn.id)).toBeUndefined();
    expect(passwordSet(conn.id)).toBe(false);
  });

  it('keeps the stored password when an edit leaves it empty', () => {
    const conn = saveConnection(input);
    saveConnection({ ...input, name: 'Renamed', password: '' }, conn.id);
    expect(getConnection(conn.id).name).toBe('Renamed');
    expect(connectionPassword(conn.id)).toBe('pw');
    deleteConnection(conn.id);
  });

  it('validates the input', () => {
    expect(() => saveConnection({ ...input, password: '' })).toThrow(/Password is required/);
    expect(() => saveConnection({ ...input, host: 'bad host;rm' })).toThrow(/Host/);
    expect(() => saveConnection({ ...input, mgmtPort: 70000 })).toThrow(/port/);
    expect(() => saveConnection({ ...input, forward: { enabled: true, commands: '  ' } })).toThrow(/commands/);
  });
});
