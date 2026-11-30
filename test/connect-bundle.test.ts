import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const d = fs.mkdtempSync(`${os.tmpdir()}/orrery-bundle-`);
  process.env.ORRERY_DATA = d;

  return d;
});

const { importConfig, validateConfig } = await import('../server/config-share');
const { openDb } = await import('../server/db');
const { defaults, settings } = await import('../server/settings');
const { initVault } = await import('../server/vault');

const bundle = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'connect-orrery.json'), 'utf8')) as unknown;

beforeAll(() => {
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

afterAll(() => undefined);

describe('scripts/connect-orrery.json', () => {
  it('is a configuration file the app accepts, without reaching for the network', async () => {
    const validation = await validateConfig(bundle, { live: false });
    expect(validation.sections.map((s) => s.id).sort()).toEqual(['ado', 'repos']);
    expect(validation.sections.flatMap((s) => s.items).map((i) => [i.key, i.status])).toEqual([
      ['orrery', 'ok'],
      ['orrery', 'ok'],
    ]);
  });

  it('adds the GitHub board and the repository, so work items can be compared', async () => {
    const result = await importConfig(bundle, { selection: { ado: ['orrery'], repos: ['orrery'] } });
    expect(result.skipped).toEqual([]);
    const board = settings.get<{ name: string; provider: string; organization: string; project: string }[]>('tracker.areas', defaults.areas)[0];
    expect(board).toMatchObject({ name: 'orrery', provider: 'github', organization: 'arax-zaeimi', project: 'orrery' });
    expect(settings.get('repos', defaults.repos)).toEqual([{ name: 'orrery', url: 'https://github.com/arax-zaeimi/orrery.git' }]);
    expect(settings.get('tracker.activeArea', '')).toBe('orrery');
  });
});
