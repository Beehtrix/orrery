import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { codingAgent, engineFor, listEngines, parseEngineId } from '../server/engine/registry';
import { settings } from '../server/settings';
import { toAdoFields } from '../server/trackers/azure-devops/index';
import { branchRef, categoryOf, htmlToText, refOf } from '../server/trackers/common';
import { normalizeArea, trackerContext, trackerFor } from '../server/trackers/index';
import type { TrackerArea } from '../server/trackers/types';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-providers-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

const area = (patch: Partial<TrackerArea>): TrackerArea => ({ name: 'b', provider: 'github', organization: 'acme', project: 'app', team: '', areaPath: '', workItemTypes: [], stateAfterPullRequest: '', ...patch });

describe('work item references', () => {
  it.each([
    [{ id: 12, key: 'AB#12' }, 'AB#12', 'AB#12'],
    [{ id: 10001, key: 'PROJ-7' }, 'PROJ-7', 'PROJ-7'],
    [{ id: 12, key: '#12' }, '#12', 'issue-12'],
    [{ id: 12 }, '#12', 'issue-12'],
  ])('%o is written %s and branched %s', (item, ref, branch) => {
    // Given a work item of some tracker
    // When it is referenced and branched
    // Then the tracker's own convention is used
    expect(refOf(item)).toBe(ref);
    expect(branchRef(item)).toBe(branch);
  });
});

describe('state categories', () => {
  it.each([
    ['unstarted', 'Proposed'],
    ['backlog', 'Proposed'],
    ['started', 'InProgress'],
    ['indeterminate', 'InProgress'],
    ['completed', 'Completed'],
    ['done', 'Completed'],
    ['canceled', 'Removed'],
  ])('%s maps to %s', (kind, category) => {
    expect(categoryOf(kind)).toBe(category);
  });
});

describe('trackers', () => {
  it('maps neutral fields to Azure DevOps reference names', () => {
    expect(toAdoFields({ state: 'Active', assignee: 'me@x.com', remainingWork: '0' })).toEqual({
      'System.State': 'Active',
      'System.AssignedTo': 'me@x.com',
      'Microsoft.VSTS.Scheduling.RemainingWork': '0',
    });
  });

  it('treats boards saved before providers existed as Azure DevOps', () => {
    const legacy = { name: 'old', organization: 'org', project: 'p', team: 't', areaPath: 'p', workItemTypes: [], stateAfterPullRequest: 'Resolved' } as unknown as TrackerArea;
    expect(normalizeArea(legacy).provider).toBe('azure-devops');
    expect(trackerFor(legacy).kind).toBe('azure-devops');
  });

  it.each([
    [area({ provider: 'jira', organization: 'https://acme.atlassian.net', project: 'ACME' }), 'jira', 'Jira project ACME'],
    [area({ provider: 'github' }), 'github', 'GitHub Issues of acme/app'],
    [area({ provider: 'gitlab', organization: '', project: 'group/app' }), 'gitlab', 'https://gitlab.com'],
    [area({ provider: 'linear', project: 'ENG' }), 'linear', 'Linear team ENG'],
  ])('builds the %s adapter and describes it to agents', (a, kind, text) => {
    expect(trackerFor(a).kind).toBe(kind);
    expect(trackerContext(a)).toContain(text);
  });

  it('turns HTML comments into Markdown for Markdown trackers', () => {
    expect(htmlToText('<p>Tasked <b>2</b> tasks</p><p><code>[ORRERY:TASKED]</code></p>')).toBe('Tasked 2 tasks\n`[ORRERY:TASKED]`');
  });
});

describe('engines', () => {
  it('offers Copilot, enabled agents and every API connection', () => {
    // Given Claude Code enabled, Codex disabled and an Ollama connection
    settings.set('engine', {
      default: 'api:local',
      acp: { claude: { enabled: true }, codex: { enabled: false } },
      apis: [{ id: 'local', name: 'Ollama', preset: 'ollama', endpoint: 'http://localhost:11434/v1/chat/completions', model: 'qwen3:14b', authHeader: 'none' }],
    });

    // When the engines are listed
    const ids = listEngines().map((e) => e.id);

    // Then only usable ones are offered, and coding runs fall back to an agent
    expect(ids).toEqual(['copilot', 'claude', 'api:local']);
    expect(engineFor('api:local').label).toBe('Ollama');
    expect(engineFor('claude').label).toBe('Claude Code');
    expect(codingAgent()).toBe('copilot');
    expect(() => parseEngineId('codex')).toThrow(/Unknown engine/);
  });

  it('runs coding work with the chosen agent', () => {
    settings.set('engine', { default: 'claude', coder: 'claude', acp: { claude: { enabled: true } } });
    expect(codingAgent()).toBe('claude');
  });
});
