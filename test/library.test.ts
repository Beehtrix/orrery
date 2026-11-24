import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const home = mkdtempSync(path.join(os.tmpdir(), 'orrery-library-'));
let lib: typeof import('../server/library');

beforeAll(async () => {
  process.env.COPILOT_HOME = home;
  lib = await import('../server/library');
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('library export and import', () => {
  it('round-trips agents and skills and keeps existing files unless asked to overwrite', () => {
    lib.writeLibraryFile('agents/coder.agent.md', 'agent v1');
    lib.writeLibraryFile('skills/review/SKILL.md', 'skill v1');

    const bundle = lib.exportLibrary();
    expect(bundle.format).toBe('orrery-library');
    expect(bundle.files.map((f) => f.path).sort()).toEqual(['agents/coder.agent.md', 'skills/review/SKILL.md']);
    expect(lib.exportLibrary(['skills/review/SKILL.md']).files).toEqual([{ path: 'skills/review/SKILL.md', content: 'skill v1' }]);

    const files = [
      { path: 'agents/coder.agent.md', content: 'agent v2' },
      { path: 'skills/new/SKILL.md', content: 'new skill' },
    ];
    expect(lib.importLibrary(files, false)).toEqual({ imported: ['skills/new/SKILL.md'], skipped: ['agents/coder.agent.md'] });
    expect(lib.readLibraryFile('agents/coder.agent.md')).toBe('agent v1');

    expect(lib.importLibrary(files, true).imported).toHaveLength(2);
    expect(lib.readLibraryFile('agents/coder.agent.md')).toBe('agent v2');
  });

  it('rejects paths outside agents and skills before writing anything', () => {
    const files = [
      { path: 'agents/ok.md', content: 'x' },
      { path: '../outside.md', content: 'x' },
    ];
    expect(() => lib.importLibrary(files, true)).toThrow('Invalid library path');
    expect(existsSync(path.join(home, 'agents', 'ok.md'))).toBe(false);
    expect(existsSync(path.join(home, '..', 'outside.md'))).toBe(false);
    expect(readFileSync(path.join(home, 'skills', 'review', 'SKILL.md'), 'utf8')).toBe('skill v1');
  });
});
