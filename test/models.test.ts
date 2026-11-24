import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { chooseModel, lastModels } from '../server/engine/models';
import { settings } from '../server/settings';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-models-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('engine.models.copilot', { models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }, { id: 'claude-x', name: 'Claude X' }], fetchedAt: Date.now() });
});

describe('chooseModel', () => {
  it('remembers the last model per purpose', () => {
    expect(chooseModel('implement', 'claude-x')).toBe('claude-x');
    expect(chooseModel('chat', 'gpt-5.6-sol')).toBe('gpt-5.6-sol');
    expect(lastModels()).toEqual({ implement: 'claude-x', chat: 'gpt-5.6-sol' });
  });

  it('keeps the default when no model is picked', () => {
    expect(chooseModel('implement', '')).toBeUndefined();
    expect(lastModels().implement).toBe('claude-x');
  });

  it.each(['not-in-list', '--yolo', 'a b', 42])('rejects %s', (model) => {
    expect(() => chooseModel('chat', model)).toThrow(/Pick one from the list/);
  });
});
