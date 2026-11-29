import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

let db: typeof import('../server/db');
let live: typeof import('../server/runs/live');
let runs: typeof import('../server/runs/manager').runs;

beforeAll(async () => {
  // Given a data folder of its own (paths are fixed when the config module loads)
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-checkpoints-'));
  process.env.ORRERY_DATA = dir;
  db = await import('../server/db');
  live = await import('../server/runs/live');
  ({ runs } = await import('../server/runs/manager'));
  (await import('../server/vault')).initVault(path.join(dir, 'master.key'));
  db.openDb(path.join(dir, 'app.db'));
  // Importing the run manager loads most of the server; slow when the whole suite runs in parallel.
}, 60_000);

const conversation = [
  { role: 'user', text: 'first', ts: 10 },
  { role: 'agent', text: 'answer 1', ts: 11 },
  { role: 'user', text: 'second', ts: 20, images: ['a-1.png'] },
  { role: 'agent', text: 'answer 2', ts: 21 },
  { role: 'user', text: 'third', ts: 30 },
  { role: 'agent', text: 'answer 3', ts: 31 },
];

function insert(id: string, over: { kind?: string; status?: string } = {}): void {
  db.run(
    'INSERT INTO runs(id, kind, title, status, meta, transcript, automation_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, NULL, 1, 1)',
    id,
    over.kind ?? 'chat',
    'Release?',
    over.status ?? 'idle',
    JSON.stringify({ engine: 'copilot', servers: ['ado'], environment: 'stg', model: 'm', cwd: '/tmp' }),
    JSON.stringify(conversation),
  );
}

const stored = (id: string): { text: string }[] => JSON.parse(db.one<{ transcript: string }>('SELECT transcript FROM runs WHERE id = ?', id)!.transcript);

describe('restoring a checkpoint', () => {
  it('drops the user message and everything after it, and keeps that', () => {
    // Given an idle chat with three questions
    insert('r1');

    // When the checkpoint before the second question is restored
    runs.restore(runs.get('r1')!, 20);

    // Then only the first exchange is left, in memory and stored
    expect(runs.get('r1')!.transcript.map((m) => m.text)).toEqual(['first', 'answer 1']);
    expect(stored('r1').map((m) => m.text)).toEqual(['first', 'answer 1']);
  });

  it('refuses a running chat, an unknown message and other runs', () => {
    insert('r2', { status: 'running' });
    insert('r3');
    insert('r4', { kind: 'test' });

    expect(() => runs.restore(runs.get('r2')!, 20)).toThrow('Stop the chat');
    expect(() => runs.restore(runs.get('r3')!, 11)).toThrow('no longer in the chat');
    expect(() => runs.restore(runs.get('r4')!, 20)).toThrow('Only chats');
    expect(runs.get('r2')!.transcript).toHaveLength(6);
  });
});

describe('forking a chat', () => {
  it('starts a new chat with the conversation before the message, its images and settings', () => {
    // Given a chat with an image in its second question
    insert('f1');
    const image = live.runImage('f1', 'a-1.png')!.file;
    mkdirSync(path.dirname(image), { recursive: true });
    writeFileSync(image, 'png');

    // When it is forked before the third question
    const fork = runs.fork(runs.get('f1')!, 30);

    // Then the fork has the first two exchanges, the image, the chat's settings and points back to it
    expect(fork.transcript.map((m) => m.text)).toEqual(['first', 'answer 1', 'second', 'answer 2']);
    expect(existsSync(live.runImage(fork.id, 'a-1.png')!.file)).toBe(true);
    expect(fork).toMatchObject({ kind: 'chat', title: 'Release? (fork)', status: 'idle' });
    expect(fork.meta).toMatchObject({ forkOf: 'f1', engine: 'copilot', servers: ['ado'], environment: 'stg', model: 'm' });
    expect(stored(fork.id)).toHaveLength(4);
    // And the original chat is untouched
    expect(runs.get('f1')!.transcript).toHaveLength(6);
    // A fork of a fork does not stack the suffix
    expect(runs.fork(fork, 10).title).toBe('Release? (fork)');
  });

  it('works while the chat is running', () => {
    insert('f2', { status: 'running' });
    expect(runs.fork(runs.get('f2')!, 10).transcript).toEqual([]);
  });
});

describe('changing the settings of a chat', () => {
  it('switches the model in the session, but starts a new one for other MCP servers', () => {
    // Given an idle chat
    insert('s1');
    const run = runs.get('s1')!;

    // When only the model and effort change, the session can keep going
    runs.configureChat(run, { model: 'gpt-x', effort: 'high' });
    expect(run.pendingSettings).toBe('model');

    // When the servers change too, a new session is needed, even if the model changes again later
    runs.configureChat(run, { servers: ['ado', 'datadog'], environment: 'prd' });
    runs.configureChat(run, { model: 'm' });
    expect(run.pendingSettings).toBe('restart');

    // Then everything is kept
    expect(JSON.parse(db.one<{ meta: string }>('SELECT meta FROM runs WHERE id = ?', 's1')!.meta)).toMatchObject({
      model: 'm',
      effort: 'high',
      servers: ['ado', 'datadog'],
      environment: 'prd',
    });
  });

  it('changes nothing when the values stay the same, and refuses other runs', () => {
    insert('s2');
    insert('s3', { kind: 'test' });
    runs.configureChat(runs.get('s2')!, { servers: ['ado'], model: 'm' });
    expect(runs.get('s2')!.pendingSettings).toBeUndefined();
    expect(() => runs.configureChat(runs.get('s3')!, { model: 'm' })).toThrow('Only chats');
  });
});
