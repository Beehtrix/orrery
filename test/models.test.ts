import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { chooseEffort, chooseModel, effortAfterSwitch, lastModels } from '../server/engine/models';
import { settings } from '../server/settings';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-models-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('engine.models.v3.copilot', {
    models: [
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { id: 'claude-x', name: 'Claude X' },
    ],
    defaultId: 'gpt-5.6-sol',
    fetchedAt: Date.now(),
  });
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

describe('chooseEffort', () => {
  it('accepts a level the model offers, the default model when none is picked', () => {
    expect(chooseEffort('gpt-5.6-sol', 'xhigh')).toBe('xhigh');
    expect(chooseEffort(undefined, 'low')).toBe('low');
    expect(chooseEffort('claude-x', '')).toBeUndefined();
  });

  it.each([
    ['gpt-5.6-sol', 'max'],
    ['claude-x', 'high'],
    ['gpt-5.6-sol', '--yolo'],
    ['gpt-5.6-sol', 3],
  ])('rejects %s with %s', (model, effort) => {
    expect(() => chooseEffort(model, effort)).toThrow(/has no reasoning effort/);
  });

  it('keeps the effort when switching to a model that offers it, else takes its default', () => {
    expect(effortAfterSwitch('gpt-5.6-sol', 'high')).toBe('high');
    expect(effortAfterSwitch('gpt-5.6-sol', 'max')).toBe('medium');
    expect(effortAfterSwitch('claude-x', 'high')).toBeUndefined();
    expect(effortAfterSwitch('unknown', 'high')).toBe('high');
  });
});
