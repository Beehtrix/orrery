import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

let share: typeof import('../server/config-share');
let settings: typeof import('../server/settings').settings;
let secrets: typeof import('../server/settings').secrets;
let rabbitStore: typeof import('../server/rabbitmq/store');

beforeAll(async () => {
  // Given a data folder of its own (paths are fixed when the config module loads)
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-config-share-'));
  process.env.ORRERY_DATA = dir;
  process.env.COPILOT_HOME = path.join(dir, 'copilot');
  (await import('../server/vault')).initVault(path.join(dir, 'master.key'));
  (await import('../server/db')).openDb(path.join(dir, 'app.db'));
  share = await import('../server/config-share');
  ({ settings, secrets } = await import('../server/settings'));
  rabbitStore = await import('../server/rabbitmq/store');
  settings.set('repos', [{ name: 'core', url: 'https://github.com/o/core.git' }]);
  settings.set('tracker.areas', [
    {
      name: 'Team',
      provider: 'azure-devops',
      organization: 'org',
      project: 'proj',
      team: 'team',
      areaPath: 'proj',
      workItemTypes: [],
      stateAfterPullRequest: 'Resolved',
    },
  ]);
  settings.set('git.branchPrefix', 'feature/');
  secrets.set('github.token', 'personal-token');
  secrets.set('tracker.azure-devops.token', 'personal-pat');
  rabbitStore.saveConnection({
    name: 'dev broker',
    host: 'rabbit.dev',
    mgmtPort: 15672,
    amqpPort: 5672,
    username: 'guest',
    password: 'broker-secret',
    forward: { enabled: false, commands: '' },
  });
});

const live = { live: false };

describe('configuration export', () => {
  it('leaves every secret out unless asked, and never exports personal sign-ins', () => {
    // When exporting without secrets
    const bundle = share.exportConfig({});
    const text = JSON.stringify(bundle);

    // Then the settings are there but no secret value is
    expect(bundle.format).toBe(share.CONFIG_FORMAT);
    expect(bundle.sections.repos?.[0]).toMatchObject({ key: 'core', data: { url: 'https://github.com/o/core.git' } });
    expect(bundle.sections.rabbitmq?.[0].key).toBe('dev broker');
    expect(bundle.secrets).toBeUndefined();
    expect(text).not.toContain('broker-secret');
    expect(text).not.toContain('personal-token');
    expect(text).not.toContain('personal-pat');
  });

  it('encrypts secrets with the password and refuses a wrong one', () => {
    // When exporting with secrets
    const bundle = share.exportConfig({ includeSecrets: true, password: 'correct horse' });

    // Then they are only readable with the password
    expect(JSON.stringify(bundle)).not.toContain('broker-secret');
    expect(bundle.sections.rabbitmq?.[0].secretKeys).toEqual(['password']);
    expect(share.unseal(bundle.secrets!, 'correct horse')['rabbitmq/dev broker']).toEqual({ password: 'broker-secret' });
    expect(() => share.unseal(bundle.secrets!, 'wrong password')).toThrow(/Wrong password/);
    expect(JSON.stringify(share.unseal(bundle.secrets!, 'correct horse'))).not.toContain('personal-token');
  });

  it('needs a long enough password to include secrets', () => {
    expect(() => share.exportConfig({ includeSecrets: true, password: 'short' })).toThrow(/at least 8/);
  });
});

const bundleWith = (sections: Record<string, unknown[]>): unknown => ({
  format: share.CONFIG_FORMAT,
  version: 1,
  exportedAt: '2026-11-25T00:00:00Z',
  appVersion: '0.1.0',
  sections,
});

describe('configuration import', () => {
  it('rejects files that are not a configuration', async () => {
    await expect(share.validateConfig({ format: 'something-else' }, live)).rejects.toThrow(/not a Orrery configuration/);
  });

  it('flags invalid items and missing secrets before anything is imported', async () => {
    // Given a file with a bad repository URL and a broker without its password
    const bundle = bundleWith({
      repos: [{ key: 'bad', data: { url: 'http://insecure.example/repo.git' } }],
      rabbitmq: [
        {
          key: 'stg broker',
          data: {
            host: 'rabbit.stg',
            mgmtPort: 15672,
            amqpPort: 5672,
            username: 'u',
            tls: false,
            forward: { enabled: true, commands: 'kubectl port-forward svc/rabbit 15672' },
          },
          secretKeys: ['password'],
        },
      ],
    });

    // When validating
    const v = await share.validateConfig(bundle, live);

    // Then both are errors, the broker asks for its password and warns about the commands it runs
    const repo = v.sections.find((s) => s.id === 'repos')!.items[0];
    expect(repo.status).toBe('error');
    expect(repo.notes[0].text).toMatch(/https/);
    const broker = v.sections.find((s) => s.id === 'rabbitmq')!.items[0];
    expect(broker.status).toBe('error');
    expect(broker.needs).toEqual([{ name: 'password', label: 'Password', required: true, source: 'missing' }]);
    expect(broker.notes.some((n) => n.level === 'warning' && n.text.includes('kubectl port-forward'))).toBe(true);

    // When the password is typed in the dialog
    const again = await share.validateConfig(bundle, { ...live, provided: { 'rabbitmq/stg broker': { password: 'typed' } } });

    // Then the broker is no longer an error
    expect(again.sections.find((s) => s.id === 'rabbitmq')!.items[0].status).toBe('warning');
  });

  it('imports only the selected items that pass validation', async () => {
    // Given a file with a valid and an invalid repository, and a broker with its password typed
    const bundle = bundleWith({
      repos: [
        { key: 'web', data: { url: 'https://github.com/o/web.git' } },
        { key: 'bad', data: { url: 'ftp://nope' } },
      ],
      rabbitmq: [
        {
          key: 'stg broker',
          data: { host: 'rabbit.stg', mgmtPort: 15672, amqpPort: 5672, username: 'u', tls: false, forward: { enabled: false, commands: '' } },
        },
      ],
      general: [{ key: 'general', data: { engine: { default: 'copilot' }, permissionLevel: 'strict', maxReviewCycles: 2, branchPrefix: 'ab/' } }],
    });

    // When importing both repositories, the broker, and not the general settings
    const result = await share.importConfig(bundle, {
      provided: { 'rabbitmq/stg broker': { password: 'typed' } },
      selection: { repos: ['web', 'bad'], rabbitmq: ['stg broker'] },
    });

    // Then the valid ones are applied, the invalid one is skipped and unselected settings are untouched
    expect(result.applied.map((a) => `${a.section}/${a.key}`)).toEqual(['repos/web', 'rabbitmq/stg broker']);
    expect(result.skipped).toEqual([expect.objectContaining({ section: 'repos', key: 'bad' })]);
    expect(settings.get<{ name: string }[]>('repos', []).map((r) => r.name)).toEqual(['core', 'web']);
    const broker = rabbitStore.listConnections().find((c) => c.name === 'stg broker')!;
    expect(rabbitStore.connectionPassword(broker.id)).toBe('typed');
    expect(settings.get('git.branchPrefix', '')).toBe('feature/');
  });

  it('uses the secrets of the file once unlocked, and keeps an existing item id', async () => {
    // Given an export with secrets, and the broker password changed since
    const bundle = share.exportConfig({ sections: ['rabbitmq'], includeSecrets: true, password: 'correct horse' });
    const before = rabbitStore.listConnections().find((c) => c.name === 'dev broker')!;
    secrets.set(`rabbitmq.password.${before.id}`, 'changed');

    // When validating without the password, the file secrets stay locked
    const locked = await share.validateConfig(bundle, live);
    expect(locked.secrets).toBe('locked');

    // When importing with the password
    await share.importConfig(bundle, { password: 'correct horse', selection: { rabbitmq: ['dev broker'] } });

    // Then the same connection gets the password of the file
    const after = rabbitStore.listConnections().find((c) => c.name === 'dev broker')!;
    expect(after.id).toBe(before.id);
    expect(rabbitStore.connectionPassword(after.id)).toBe('broker-secret');
  });

  it('refuses automations that use MCP servers you do not have', async () => {
    const bundle = bundleWith({
      automations: [
        { key: 'Nightly', data: { prompt: 'Check things', trigger: { type: 'manual' }, servers: ['datadog-prd'], writePolicy: 'deny', enabled: true } },
      ],
    });

    const v = await share.validateConfig(bundle, live);

    const item = v.sections[0].items[0];
    expect(item.status).toBe('error');
    expect(item.notes.map((n) => n.text).join(' ')).toMatch(/datadog-prd/);
  });
});
