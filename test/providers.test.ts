import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { apiHeaders } from '../server/engine/openai';
import { codingAgent, consumeVerified, defaultEngineId, engineFor, listEngines, markVerified, parseEngineId } from '../server/engine/registry';
import { type EngineSettings, settings } from '../server/settings';
import { toAdoFields } from '../server/trackers/azure-devops/index';
import { buildBacklogWiql } from '../server/trackers/azure-devops/parse';
import { branchRef, categoryOf, htmlToText, isNotStarted, refOf } from '../server/trackers/common';
import { TRACKER_PROFILES, boardLabel } from '../server/trackers/profiles';
import { normalizeArea, trackerContext, trackerFor } from '../server/trackers/index';
import { TRACKER_KINDS, type TrackerArea } from '../server/trackers/types';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-providers-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

const area = (patch: Partial<TrackerArea>): TrackerArea => ({
  name: 'b',
  provider: 'github',
  organization: 'acme',
  project: 'app',
  team: '',
  areaPath: '',
  workItemTypes: [],
  stateAfterPullRequest: '',
  ...patch,
});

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
    const legacy = {
      name: 'old',
      organization: 'org',
      project: 'p',
      team: 't',
      areaPath: 'p',
      workItemTypes: [],
      stateAfterPullRequest: 'Resolved',
    } as unknown as TrackerArea;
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
  const ollama = {
    id: 'local',
    name: 'Ollama',
    preset: 'ollama' as const,
    endpoint: 'http://localhost:11434/v1/chat/completions',
    model: 'qwen3:14b',
    authHeader: 'none' as const,
  };

  it('offers the enabled agents and the enabled API connections', () => {
    // Given Copilot on by default, Claude Code enabled, Codex disabled, an Ollama connection and a new connection not tested yet
    settings.set('engine', {
      default: 'api:local',
      acp: { claude: { enabled: true }, codex: { enabled: false } },
      apis: [ollama, { ...ollama, id: 'new', name: 'New', enabled: false }],
    });

    // When the engines are listed
    const ids = listEngines().map((e) => e.id);

    // Then only usable ones are offered
    expect(ids).toEqual(['copilot', 'claude', 'api:local']);
    expect(engineFor('api:local').label).toBe('Ollama');
    expect(engineFor('claude').label).toBe('Claude Code');
    expect(() => parseEngineId('codex')).toThrow(/Unknown engine/);
    expect(() => parseEngineId('api:new')).toThrow(/Unknown engine/);
  });

  it('lets Copilot be switched off like any other agent', () => {
    settings.set('engine', { default: 'claude', acp: { copilot: { enabled: false }, claude: { enabled: true } } });

    expect(listEngines().map((e) => e.id)).toEqual(['claude']);
  });

  it('runs every feature on the default engine, and fails clearly when it is not enabled', () => {
    settings.set('engine', { default: 'claude', acp: { claude: { enabled: true } } });
    expect(defaultEngineId()).toBe('claude');
    expect(engineFor(undefined).label).toBe('Claude Code');

    settings.set('engine', { default: 'codex', acp: { codex: { enabled: false } } });
    expect(() => defaultEngineId()).toThrow(/not enabled/);
  });

  it('runs coding work on the default engine when it is an agent, whatever the coding agent says', () => {
    settings.set('engine', { default: 'claude', coder: 'copilot', acp: { claude: { enabled: true } } });

    expect(codingAgent()).toBe('claude');
  });

  it('uses the coding agent only when the default engine is an API connection, and says so when there is none', () => {
    settings.set('engine', { default: 'api:local', coder: 'claude', acp: { claude: { enabled: true } }, apis: [ollama] });
    expect(codingAgent()).toBe('claude');

    settings.set('engine', { default: 'api:local', apis: [ollama] });
    expect(() => codingAgent()).toThrow(/coding agent/);
  });

  it('enables an engine only after its connection test passed, once', () => {
    const off = { default: 'copilot' } as EngineSettings;
    const on = { default: 'copilot', acp: { claude: { enabled: true } }, apis: [ollama] } as EngineSettings;

    // Without a test, switching on is refused
    expect(() => consumeVerified(off, on)).toThrow(/Test the connection/);

    // After tests, the switch goes through and the results are used up
    markVerified('claude');
    markVerified('api:local');
    consumeVerified(off, on);
    expect(() => consumeVerified(off, on)).toThrow(/Test the connection/);

    // Engines that stay as they are need no test
    consumeVerified(on, on);
  });

  it('sends the Anthropic key and version headers to the Anthropic API only', () => {
    expect(apiHeaders('https://api.anthropic.com/v1/chat/completions', 'bearer', 'k')).toEqual({
      Authorization: 'Bearer k',
      'x-api-key': 'k',
      'anthropic-version': '2023-06-01',
    });
    expect(apiHeaders('https://api.openai.com/v1/chat/completions', 'bearer', 'k')).toEqual({ Authorization: 'Bearer k' });
    expect(apiHeaders('https://x.openai.azure.com/openai/v1/chat/completions', 'api-key', 'k')).toEqual({ 'api-key': 'k' });
    expect(apiHeaders('http://localhost:11434/v1/chat/completions', 'none', 'k')).toEqual({});
  });
});

describe('boards on any tracker', () => {
  const board = (patch: Partial<TrackerArea>): TrackerArea =>
    normalizeArea({
      name: 'b',
      provider: 'github',
      organization: '',
      project: '',
      team: '',
      areaPath: '',
      workItemTypes: [],
      stateAfterPullRequest: '',
      ...patch,
    });

  it('describes every tracker: its connection fields, sprint and child names, and token', () => {
    for (const kind of TRACKER_KINDS) {
      const p = TRACKER_PROFILES[kind];
      expect(p.kind).toBe(kind);
      expect(p.fields.some((f) => f.required)).toBe(true);
      expect(p.sprint.singular && p.child.singular && p.token.label).toBeTruthy();
    }
    expect(TRACKER_PROFILES.github.sprint.singular).toBe('Milestone');
    expect(TRACKER_PROFILES.linear.sprint.singular).toBe('Cycle');
    expect(TRACKER_PROFILES.github.states).toBe('open-closed');
  });

  it('names the board the way each tracker addresses it', () => {
    expect(boardLabel(board({ organization: 'acme', project: 'web' }))).toBe('acme/web');
    expect(boardLabel(board({ provider: 'jira', organization: 'https://acme.atlassian.net/', project: 'PROJ' }))).toBe('PROJ on acme.atlassian.net');
    expect(boardLabel(board({ provider: 'azure-devops', organization: 'org', project: 'Shop', team: 'Payments' }))).toBe('org / Shop / Payments');
    expect(boardLabel(board({ provider: 'linear', project: 'ENG' }))).toBe('Linear team ENG');
  });

  it('starts flows on items nobody started, whatever the tracker calls that state', () => {
    // Given the workflow of the tracker when it is known
    const jira = [
      { name: 'To Do', category: 'Proposed' },
      { name: 'In Progress', category: 'InProgress' },
      { name: 'Done', category: 'Completed' },
    ];

    // Then its "not started" category decides, else the name
    expect(isNotStarted('To Do', jira)).toBe(true);
    expect(isNotStarted('In Progress', jira)).toBe(false);
    expect(isNotStarted('Open')).toBe(true);
    expect(isNotStarted('Approved')).toBe(true);
    expect(isNotStarted('New')).toBe(true);
    expect(isNotStarted('Active')).toBe(false);
    expect(isNotStarted('Closed')).toBe(false);
  });

  it('lists an Azure DevOps backlog without an area path or a type filter', () => {
    expect(buildBacklogWiql('', [])).not.toMatch(/AreaPath|WorkItemType/);
    expect(buildBacklogWiql('ShopPayments', ['Bug'])).toContain("[System.AreaPath] UNDER 'ShopPayments' AND [System.WorkItemType] IN ('Bug')");
  });
});
