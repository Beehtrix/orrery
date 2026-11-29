import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  absoluteLink,
  adoptWebhook,
  announce,
  announcementChannels,
  chatChannels,
  chatKindForUrl,
  discordPayload,
  genericPayload,
  payloadFor,
  saveChatChannels,
  sendToChannel,
  slackEscape,
  slackPayload,
  teamsPayload,
} from '../server/chat';
import { openDb, run as dbRun } from '../server/db';
import { secrets, settings } from '../server/settings';
import { retryAfterMs, typeFromLabels, urlsIn } from '../server/trackers/common';
import { trackerAccountKey, trackerTokenKey } from '../server/trackers/credentials';
import { trackerContext, trackerFor } from '../server/trackers/index';
import { statusLabels } from '../server/trackers/monday';
import { RemoteRefs } from '../server/trackers/refs';
import type { TrackerArea, TrackerKind } from '../server/trackers/types';
import { validateArea } from '../server/validate';
import { initVault } from '../server/vault';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrery-integrations-'));
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  form?: FormData;
}

/** Stubs fetch: each request is recorded and answered by `answer` (JSON unless a Response is returned). */
function fakeFetch(answer: (c: Call) => unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const raw = init.body;
    const call: Call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof raw === 'string' ? JSON.parse(raw) : undefined,
      form: raw instanceof FormData ? raw : undefined,
    };
    calls.push(call);
    const r = answer(call);
    return r instanceof Response ? r : new Response(r === undefined ? '' : JSON.stringify(r), { status: 200 });
  });
  return calls;
}

const board = (provider: TrackerKind, patch: Partial<TrackerArea> = {}): TrackerArea => ({
  name: provider,
  provider,
  organization: '',
  project: 'B1',
  team: '',
  areaPath: '',
  workItemTypes: [],
  stateAfterPullRequest: '',
  ...patch,
});

describe('boards of the new trackers', () => {
  it.each([
    ['trello', 'Trello board B1'],
    ['clickup', 'ClickUp list B1'],
    ['asana', 'Asana project B1'],
    ['monday', 'monday.com board B1'],
  ] as const)('saves a %s board with only its id, and describes it to agents', (kind, text) => {
    // Given a board with only the field the tracker asks for
    const saved = validateArea({ ...board(kind), organization: undefined });

    // Then it is valid, and agents are told where it lives
    expect(saved.provider).toBe(kind);
    expect(trackerFor(saved).kind).toBe(kind);
    expect(trackerContext(saved)).toBe(text);
  });

  it('still asks for the organization where the tracker needs one', () => {
    expect(() => validateArea({ ...board('jira'), organization: '' })).toThrow();
  });

  it('gives remote string ids stable local numbers, per board', () => {
    // Given two boards that both see the remote id "abc"
    const a = new RemoteRefs('trello:one');
    const b = new RemoteRefs('trello:two');

    // Then each board keeps its own number for it, the same every time
    const n = a.local('abc');
    expect(a.local('abc')).toBe(n);
    expect(b.local('abc')).not.toBe(n);
    expect(a.remote(n)).toBe('abc');
    expect(() => a.remote(999_999)).toThrow(/not known/);
  });

  it('types untyped items like GitHub issues: Task under a parent, Bug when labelled so', () => {
    expect(typeFromLabels(true, ['bug'])).toBe('Task');
    expect(typeFromLabels(false, ['Bug'])).toBe('Bug');
    expect(typeFromLabels(false, [])).toBe('User Story');
  });

  it('finds the links written in comments', () => {
    expect(urlsIn('PR: https://github.com/a/b/pull/3. See (https://x.io/y) and https://github.com/a/b/pull/3')).toEqual([
      'https://github.com/a/b/pull/3',
      'https://x.io/y',
    ]);
  });
});

describe('rate limit waits', () => {
  it('reads Retry-After seconds, else an X-RateLimit-Reset epoch', () => {
    expect(retryAfterMs(new Headers({ 'Retry-After': '30' }))).toBe(30_000);
    expect(retryAfterMs(new Headers({ 'X-RateLimit-Reset': '1010' }), 1_000_000)).toBe(10_000);
    expect(retryAfterMs(new Headers())).toBeUndefined();
  });
});

describe('Trello', () => {
  it('signs every call with the API key and token header, and lists the open cards of the open lists', async () => {
    // Given a Trello key and token
    settings.set(trackerAccountKey('trello'), 'KEY');
    secrets.set(trackerTokenKey('trello'), 'TOKEN');
    const calls = fakeFetch((c) => {
      if (c.url.includes('/lists')) {
        return [
          { id: 'L1', name: 'To Do', pos: 1 },
          { id: 'L2', name: 'Done', pos: 2 },
        ];
      }
      if (c.url.includes('/members')) {
        return [{ id: 'M1', fullName: 'Ana Lee', username: 'analee' }];
      }
      if (c.url.includes('/cards/open')) {
        return [
          {
            id: 'c1',
            shortLink: 'aaaa1111',
            shortUrl: 'https://trello.com/c/aaaa1111',
            url: 'https://trello.com/c/aaaa1111/x',
            name: 'Fix login',
            idList: 'L1',
            idMembers: ['M1'],
            pos: 2,
          },
          { id: 'c2', shortLink: 'bbbb2222', url: 'https://trello.com/c/bbbb2222/y', name: 'Shipped', idList: 'L2', pos: 1 },
        ];
      }
      return { id: 'BOARDID', name: 'Web' };
    });

    // When the backlog is read
    const { items } = await trackerFor(board('trello', { project: 'HbTEX5hb' })).load('backlog');

    // Then the documented header is used, the board is addressed by its short link, and finished lists are left out
    expect(calls.every((c) => c.headers.authorization === 'OAuth oauth_consumer_key="KEY", oauth_token="TOKEN"')).toBe(true);
    expect(calls.some((c) => c.url.startsWith('https://api.trello.com/1/boards/HbTEX5hb?'))).toBe(true);
    expect(calls.some((c) => c.url.startsWith('https://api.trello.com/1/boards/BOARDID/cards/open?'))).toBe(true);
    expect(items.map((w) => [w.title, w.state, w.type, w.key, w.assignedTo?.email])).toEqual([['Fix login', 'To Do', 'Task', 'aaaa1111', 'analee']]);
  });

  it('moves a card by its list, comments with the text parameter and attaches links by URL', async () => {
    settings.set(trackerAccountKey('trello'), 'KEY');
    secrets.set(trackerTokenKey('trello'), 'TOKEN');
    const tracker = trackerFor(board('trello', { project: 'B2' }));
    const id = new RemoteRefs('trello:B2').local('c9');
    const calls = fakeFetch((c) => {
      if (c.url.includes('/lists')) {
        return [{ id: 'L3', name: 'In Review', pos: 1 }];
      }
      if (c.url.includes('/members')) {
        return [];
      }
      if (c.url.includes('/attachments') && c.method === 'GET') {
        return [];
      }
      return { id: c.url.includes('/boards/') ? 'B2ID' : 'c9', name: 'Card', idList: 'L3', url: 'https://trello.com/c/z' };
    });

    await tracker.update(id, { state: 'In Review' });
    await tracker.addComment(id, '<p>Done <b>now</b></p>');
    await tracker.addLink(id, 'https://github.com/a/b/pull/1', 'Pull request');

    const put = calls.find((c) => c.method === 'PUT')!;
    expect(new URL(put.url).pathname).toBe('/1/cards/c9');
    expect(new URL(put.url).searchParams.get('idList')).toBe('L3');
    const comment = calls.find((c) => c.url.includes('/actions/comments'))!;
    expect(comment.method).toBe('POST');
    expect(new URL(comment.url).searchParams.get('text')).toBe('Done now');
    const attach = calls.find((c) => c.method === 'POST' && c.url.includes('/attachments'))!;
    expect(new URL(attach.url).searchParams.get('url')).toBe('https://github.com/a/b/pull/1');
  });

  it('says plainly that cards cannot be split into tasks', async () => {
    await expect(trackerFor(board('trello')).createChild({} as never, 'Task', {})).rejects.toThrow(/no cards under them/);
  });
});

describe('ClickUp', () => {
  it('sends the personal token as is, pages until last_page and reads estimates in hours', async () => {
    secrets.set(trackerTokenKey('clickup'), 'pk_123');
    const calls = fakeFetch((c) => {
      if (c.url.endsWith('/list/901')) {
        return {
          name: 'Sprint list',
          statuses: [
            { status: 'to do', type: 'open', orderindex: 0 },
            { status: 'in progress', type: 'custom', orderindex: 1 },
            { status: 'complete', type: 'closed', orderindex: 2 },
          ],
        };
      }
      const page = Number(new URL(c.url).searchParams.get('page'));
      return page === 0
        ? {
            tasks: [
              {
                id: 'abc',
                name: 'Login',
                status: { status: 'to do', type: 'open' },
                time_estimate: 7_200_000,
                url: 'https://app.clickup.com/t/abc',
                tags: [{ name: 'bug' }],
              },
            ],
            last_page: false,
          }
        : {
            tasks: [{ id: 'def', name: 'Child', parent: 'abc', status: { status: 'in progress', type: 'custom' }, url: 'https://app.clickup.com/t/def' }],
            last_page: true,
          };
    });

    const { items } = await trackerFor(board('clickup', { project: '901' })).load('backlog');

    expect(calls.every((c) => c.headers.authorization === 'pk_123')).toBe(true);
    expect(calls.filter((c) => c.url.includes('/task?')).map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['0', '1']);
    const [login, child] = items;
    expect([login.type, login.originalEstimate, login.stateCategory]).toEqual(['Bug', 2, 'Proposed']);
    expect([child.type, child.parentId, child.stateCategory]).toEqual(['Task', login.id, 'InProgress']);
  });

  it('assigns by adding the new person and removing the others', async () => {
    secrets.set(trackerTokenKey('clickup'), 'pk_123');
    const id = new RemoteRefs('clickup:902').local('t1');
    const calls = fakeFetch((c) => {
      if (c.url.includes('/member')) {
        return { members: [{ id: 7, username: 'Ana', email: 'ana@x.com' }] };
      }
      if (c.url.endsWith('/user')) {
        return { user: { id: 9, username: 'Me', email: 'me@x.com' } };
      }
      if (c.url.endsWith('/list/902')) {
        return { name: 'L', statuses: [] };
      }
      return { id: 't1', name: 'T', url: 'u', assignees: [{ id: 9, username: 'Me', email: 'me@x.com' }] };
    });

    await trackerFor(board('clickup', { project: '902' })).update(id, { assignee: 'ana@x.com', originalEstimate: '1.5' });

    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('https://api.clickup.com/api/v2/task/t1');
    expect(put.body).toEqual({ time_estimate: 5_400_000, assignees: { add: [7], rem: [9] } });
  });
});

describe('Asana', () => {
  it('reads incomplete tasks with a Bearer token, and maps sections and the completed flag to states', async () => {
    secrets.set(trackerTokenKey('asana'), 'pat');
    const calls = fakeFetch((c) => {
      const u = new URL(c.url);
      if (u.pathname.endsWith('/projects/P1')) {
        return { data: { gid: 'P1', workspace: { gid: 'W1' } } };
      }
      if (u.pathname.endsWith('/sections')) {
        return {
          data: [
            { gid: 'S1', name: 'To do' },
            { gid: 'S2', name: 'Doing' },
          ],
          next_page: null,
        };
      }
      if (u.pathname.endsWith('/users')) {
        return { data: [{ gid: 'U1', name: 'Ana', email: 'ana@x.com' }], next_page: null };
      }
      return {
        data: [
          {
            gid: 'T1',
            name: 'Login',
            completed: false,
            assignee: { gid: 'U1', name: 'Ana' },
            memberships: [{ project: { gid: 'P1' }, section: { gid: 'S2', name: 'Doing' } }],
            permalink_url: 'https://app.asana.com/x',
          },
        ],
        next_page: null,
      };
    });

    const tracker = trackerFor(board('asana', { project: 'P1' }));
    const { items } = await tracker.load('backlog');

    expect(calls.every((c) => c.headers.authorization === 'Bearer pat')).toBe(true);
    const list = calls.find((c) => c.url.includes('/projects/P1/tasks'))!;
    expect(new URL(list.url).searchParams.get('completed_since')).toBe('now');
    expect(new URL(list.url).searchParams.get('limit')).toBe('100');
    expect([items[0].state, items[0].assignedTo]).toEqual(['Doing', { name: 'Ana', email: 'ana@x.com' }]);
    expect((await tracker.states('User Story')).map((s) => s.name)).toEqual(['To do', 'Doing', 'Completed']);
    expect((await tracker.states('Task')).map((s) => s.name)).toEqual(['Open', 'Completed']);
  });

  it('completes and assigns in the data envelope, and attaches links as external multipart attachments', async () => {
    secrets.set(trackerTokenKey('asana'), 'pat');
    const id = new RemoteRefs('asana:P3').local('T3');
    const calls = fakeFetch((c) => (c.url.includes('/attachments?') ? { data: [], next_page: null } : { data: { gid: 'T3', name: 'T' } }));
    const tracker = trackerFor(board('asana', { project: 'P3' }));

    await tracker.update(id, { state: 'Completed', assignee: 'ana@x.com' });
    await tracker.addLink(id, 'https://github.com/a/b/pull/2', 'PR');

    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.body).toEqual({ data: { completed: true, assignee: 'ana@x.com' } });
    const attach = calls.find((c) => c.method === 'POST' && c.url.endsWith('/attachments'))!;
    expect(attach.form?.get('resource_subtype')).toBe('external');
    expect(attach.form?.get('url')).toBe('https://github.com/a/b/pull/2');
    expect(attach.form?.get('parent')).toBe('T3');
    expect(attach.headers['content-type']).toBeUndefined();
  });
});

describe('monday.com', () => {
  const statusColumn = {
    id: 'status',
    type: 'status',
    settings: {
      labels: [
        { id: 0, label: 'Working on it', index: 0 },
        { id: 1, label: 'Done', index: 1, is_done: true },
      ],
    },
  };

  it('reads Status labels from the column settings', () => {
    expect(statusLabels(statusColumn).map((l) => [l.label, !!l.is_done])).toEqual([
      ['Working on it', false],
      ['Done', true],
    ]);
    expect(statusLabels({ ...statusColumn, settings: JSON.stringify(statusColumn.settings) })).toHaveLength(2);
  });

  it('pins the API version, leaves done items out and sets columns with change_multiple_column_values', async () => {
    secrets.set(trackerTokenKey('monday'), 'tok');
    const people = { id: 'person', type: 'people' };
    const calls = fakeFetch((c) => {
      const q = (c.body as { query: string }).query;
      if (q.includes('owners')) {
        return { data: { boards: [{ id: '55', columns: [statusColumn, people], owners: [{ id: '7', name: 'Ana', email: 'ana@x.com' }], subscribers: [] }] } };
      }
      if (q.includes('items_page')) {
        return {
          data: {
            boards: [
              {
                items_page: {
                  cursor: null,
                  items: [
                    {
                      id: '100',
                      name: 'Open one',
                      url: 'https://x.monday.com/items/100',
                      column_values: [{ id: 'status', type: 'status', label: 'Working on it', is_done: false }],
                    },
                    { id: '101', name: 'Done one', column_values: [{ id: 'status', type: 'status', label: 'Done', is_done: true }] },
                  ],
                },
              },
            ],
          },
        };
      }
      if (q.includes('change_multiple_column_values')) {
        return { data: { change_multiple_column_values: { id: 'status' } } };
      }
      return { data: { items: [{ id: '100', name: 'Open one', board: { id: '55', columns: [statusColumn, people] }, column_values: [] }] } };
    });
    const tracker = trackerFor(board('monday', { project: '55' }));

    const { items } = await tracker.load('backlog');
    await tracker.update(items[0].id, { state: 'Done', assignee: 'ana@x.com' });

    expect(calls.every((c) => c.headers.authorization === 'tok' && c.headers['api-version'] === '2026-10')).toBe(true);
    expect(items.map((w) => w.title)).toEqual(['Open one']);
    const change = calls.find((c) => (c.body as { query: string }).query.includes('change_multiple_column_values'))!;
    const vars = (change.body as { variables: { item: string; board: string; values: string } }).variables;
    expect([vars.item, vars.board]).toEqual(['100', '55']);
    expect(JSON.parse(vars.values)).toEqual({ status: { label: 'Done' }, person: { personsAndTeams: [{ id: 7, kind: 'person' }] } });
  });

  it('fails on GraphQL errors even when the HTTP status is 200', async () => {
    secrets.set(trackerTokenKey('monday'), 'tok');
    fakeFetch(() => ({ errors: [{ message: 'User unauthorized to perform action' }] }));
    await expect(trackerFor(board('monday', { project: '77' })).me()).rejects.toThrow(/unauthorized/);
  });
});

describe('team chat messages', () => {
  const m = { kind: 'prReady' as const, title: 'PR ready', body: 'a < b & c', url: 'https://app.example/#/runs/1' };

  it('builds Slack Block Kit with a text fallback and escaped mrkdwn', () => {
    const p = slackPayload(m) as { text: string; blocks: { type: string; text?: { type: string; text: string }; elements?: { text: string }[] }[] };
    expect(p.text).toBe('PR ready: a < b & c');
    expect(p.blocks[0]).toEqual({ type: 'header', text: { type: 'plain_text', text: 'PR ready' } });
    expect(p.blocks[1].text).toEqual({ type: 'mrkdwn', text: 'a &lt; b &amp; c' });
    expect(p.blocks[2].elements?.[0].text).toContain('<https://app.example/#/runs/1|Open in Orrery>');
    expect(slackEscape('<@U1> & >')).toBe('&lt;@U1&gt; &amp; &gt;');
  });

  it('keeps Slack blocks inside their documented limits', () => {
    const p = slackPayload({ ...m, title: 'x'.repeat(500), body: 'y'.repeat(9000) }) as { blocks: { text?: { text: string } }[] };
    expect(p.blocks[0].text!.text.length).toBe(150);
    expect(p.blocks[1].text!.text.length).toBe(3000);
  });

  it('wraps an Adaptive Card the way the Teams Workflows webhook expects', () => {
    const p = teamsPayload(m) as {
      type: string;
      attachments: { contentType: string; contentUrl: null; content: { type: string; actions: { type: string; url: string }[] } }[];
    };
    expect(p.type).toBe('message');
    expect(p.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(p.attachments[0].contentUrl).toBeNull();
    expect(p.attachments[0].content.type).toBe('AdaptiveCard');
    expect(p.attachments[0].content.actions[0]).toEqual({ type: 'Action.OpenUrl', title: 'Open in Orrery', url: m.url });
    expect(JSON.stringify(teamsPayload({ ...m, body: 'z'.repeat(100_000) })).length).toBeLessThan(28 * 1024);
  });

  it('sends Discord one embed with mentions turned off', () => {
    const p = discordPayload({ ...m, title: 't'.repeat(400), body: 'd'.repeat(5000) }, new Date('2026-01-01T00:00:00Z')) as {
      embeds: { title: string; description: string; url: string; timestamp: string }[];
      allowed_mentions: unknown;
    };
    expect(p.allowed_mentions).toEqual({ parse: [] });
    expect(p.embeds[0].title.length).toBe(256);
    expect(p.embeds[0].description.length).toBe(4096);
    expect(p.embeds[0].timestamp).toBe('2026-01-01T00:00:00.000Z');
  });

  it('posts any other service a plain JSON body with the text chat apps show and fields tools can route on', () => {
    const p = genericPayload({ ...m, body: 'details' }, new Date('2026-01-01T00:00:00Z'));

    expect(p).toEqual({
      text: 'PR ready\n\ndetails\n\nhttps://app.example/#/runs/1',
      title: 'PR ready',
      body: 'details',
      url: 'https://app.example/#/runs/1',
      event: 'prReady',
      source: 'orrery',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(payloadFor('webhook', m)).toMatchObject({ event: 'prReady', source: 'orrery' });
    expect((genericPayload({ ...m, body: 'x'.repeat(10_000) }).text as string).length).toBe(4000);
  });

  it('links app paths on the public URL and keeps https links', () => {
    expect(absoluteLink('/runs/1', 'https://orrery.example')).toBe('https://orrery.example/#/runs/1');
    expect(absoluteLink('https://github.com/a/b/pull/1', 'https://orrery.example')).toBe('https://github.com/a/b/pull/1');
  });
});

describe('webhooks that belonged to automations', () => {
  it.each([
    ['https://hooks.slack.com/services/T/B/X', 'slack'],
    ['https://discord.com/api/webhooks/1/x', 'discord'],
    ['https://prod-12.westeurope.logic.azure.com:443/workflows/abc', 'teams'],
    ['https://contoso.webhook.office.com/webhookb2/abc', 'teams'],
    ['https://chat.example.com/hooks/abc', 'webhook'],
    ['not a url', 'webhook'],
  ])('reads %s as %s', (url, kind) => {
    expect(chatKindForUrl(url)).toBe(kind);
  });

  it('turns a stored webhook URL into a channel for automations, once', () => {
    settings.set('chat.channels', []);

    expect(adoptWebhook('Nightly (moved from its webhook)', 'https://hooks.slack.com/services/N/1/a')).toBe(true);
    expect(adoptWebhook('Nightly again', 'https://hooks.slack.com/services/N/1/a')).toBe(false);

    const [channel] = chatChannels();
    expect(chatChannels()).toHaveLength(1);
    expect(channel).toMatchObject({ kind: 'slack', events: ['automation'], enabled: true });
    expect(secrets.get(`chat.channel.${channel.id}.url`)).toBe('https://hooks.slack.com/services/N/1/a');
  });

  it('switches an existing channel with the same URL to automations instead of adding a second one', () => {
    settings.set('chat.channels', []);
    saveChatChannels([{ id: 'same', name: 'dev', kind: 'discord', events: ['flow'], enabled: true }], { same: 'https://discord.com/api/webhooks/9/y' });

    expect(adoptWebhook('Report', 'https://discord.com/api/webhooks/9/y')).toBe(true);

    expect(chatChannels()).toHaveLength(1);
    expect(chatChannels()[0].events).toEqual(['flow', 'automation']);
  });
});

describe('release announcements', () => {
  const message = {
    title: 'orders-hub - stg - v1',
    body: 'Contributors: @Ann, @Bob',
    url: 'https://pr/7',
    linkTitle: 'Open pull request',
    people: [{ name: 'Ann', email: 'ann@x' }, { name: 'Bob' }],
  };

  it('tags the people with an e-mail in Teams and names them in plain text elsewhere', () => {
    const teams = JSON.stringify(payloadFor('teams', { ...message, kind: 'release' }));
    expect(teams).toContain('<at>Ann</at>');
    expect(teams).toContain('"mentioned":{"id":"ann@x","name":"Ann"}');
    expect(teams).toContain('Open pull request');
    expect(teams).toContain('@Bob');

    const slack = JSON.stringify(payloadFor('slack', { ...message, kind: 'release' }));
    expect(slack).toContain('@Ann');
    expect(slack).toContain('Open pull request');
    expect(payloadFor('webhook', { ...message, kind: 'release' })).toMatchObject({ event: 'release' });
  });

  it('goes to the enabled channels that picked it, and says which took it', async () => {
    // Given a Teams and a Slack channel that picked release announcements, and a Discord one that did not
    settings.set('chat.channels', []);
    saveChatChannels(
      [
        { id: 'r-teams', name: 'releases', kind: 'teams', events: ['release'], enabled: true },
        { id: 'r-slack', name: 'dev', kind: 'slack', events: ['release', 'flow'], enabled: true },
        { id: 'r-discord', name: 'noise', kind: 'discord', events: ['flow'], enabled: true },
      ],
      {
        'r-teams': 'https://prod.logic.azure.com/x?sig=1',
        'r-slack': 'https://hooks.slack.com/services/R/1/a',
        'r-discord': 'https://discord.com/api/webhooks/1/z',
      },
    );
    const calls = fakeFetch((c) => (c.url.includes('slack') ? new Response('invalid_token', { status: 403 }) : new Response('ok', { status: 200 })));

    // When it is announced
    const result = await announce(message);

    // Then only the two channels were called; Teams took it and Slack's refusal is reported
    expect(announcementChannels().map((c) => c.id)).toEqual(['r-teams', 'r-slack']);
    expect(calls.map((c) => c.url).sort()).toEqual(['https://hooks.slack.com/services/R/1/a', 'https://prod.logic.azure.com/x?sig=1']);
    expect(result.posted).toEqual(['releases']);
    expect(result.failed).toEqual([{ channel: 'dev', error: 'Slack 403: invalid_token' }]);
  });

  it('fails clearly when no channel picked it, or none took it', async () => {
    settings.set('chat.channels', []);
    await expect(announce(message)).rejects.toThrow(/pick "Release announcements"/);

    saveChatChannels([{ id: 'only', name: 'dev', kind: 'slack', events: ['release'], enabled: true }], { only: 'https://hooks.slack.com/services/R/1/a' });
    fakeFetch(() => new Response('no_service', { status: 404 }));
    await expect(announce(message)).rejects.toThrow('dev: Slack 404: no_service');
  });
});

describe('the Teams webhook of Settings > Deployments', () => {
  it('moves to Team chat as a channel for release announcements', () => {
    settings.set('chat.channels', []);

    expect(adoptWebhook('Release announcements (moved from Deployments)', 'https://prod.logic.azure.com/y?sig=2', 'release')).toBe(true);

    expect(chatChannels()).toMatchObject([{ kind: 'teams', events: ['release'], enabled: true }]);
  });
});

describe('team chat delivery', () => {
  it('retries once after the wait a Slack 429 asks for', async () => {
    // Given a Slack channel whose first post is rate limited
    const [channel] = saveChatChannels([{ id: 'slack1', name: 'dev', kind: 'slack', events: ['prReady'], enabled: true }], {
      slack1: 'https://hooks.slack.com/services/T/B/X',
    });
    let n = 0;
    const calls = fakeFetch(() =>
      n++ === 0 ? new Response('rate_limited', { status: 429, headers: { 'Retry-After': '0' } }) : new Response('ok', { status: 200 }),
    );

    // When a message is sent
    await sendToChannel(channel, { kind: 'prReady', title: 'PR', body: '' });

    // Then it was posted twice, as JSON, to the webhook URL
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('https://hooks.slack.com/services/T/B/X');
    expect(calls[1].headers['content-type']).toBe('application/json');
  });

  it('reports Slack error codes and a Discord webhook that no longer exists', async () => {
    const [slack, discord] = saveChatChannels(
      [
        { id: 's2', name: 'a', kind: 'slack', events: [], enabled: true },
        { id: 'd2', name: 'b', kind: 'discord', events: [], enabled: true },
      ],
      { s2: 'https://hooks.slack.com/services/A', d2: 'https://discord.com/api/webhooks/1/x' },
    );
    fakeFetch((c) =>
      c.url.includes('slack')
        ? new Response('channel_is_archived', { status: 410 })
        : new Response('{"message":"Unknown Webhook","code":10015}', { status: 404 }),
    );

    await expect(sendToChannel(slack, { kind: 'flow', title: 't', body: '' })).rejects.toThrow('Slack 410: channel_is_archived');
    await expect(sendToChannel(discord, { kind: 'flow', title: 't', body: '' })).rejects.toThrow(/no longer knows this webhook/);
  });

  it('keeps stored webhook URLs unless replaced, and refuses other schemes', () => {
    saveChatChannels([{ id: 'k1', name: 'keep', kind: 'teams', events: [], enabled: true }], { k1: 'https://prod.logic.azure.com/x' });
    saveChatChannels([{ id: 'k1', name: 'keep', kind: 'teams', events: [], enabled: true }], { k1: '********' });
    expect(secrets.get('chat.channel.k1.url')).toBe('https://prod.logic.azure.com/x');
    expect(() => saveChatChannels([{ id: 'k1', name: 'keep', kind: 'teams', events: [], enabled: true }], { k1: 'http://insecure' })).toThrow(/https/);
    expect(() => saveChatChannels([{ id: 'x', name: 'x', kind: 'irc', events: [], enabled: true }])).toThrow(/unknown chat app/);
  });
});

describe('secrets that cannot be read', () => {
  it('say so once in the log instead of looking unset', () => {
    // Given a stored value that does not decrypt (the master key changed, or the row is damaged)
    dbRun('INSERT INTO secrets(key, value) VALUES(?, ?)', 'broken.secret', 'v1:AAAA');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // When it is read twice
    const first = secrets.get('broken.secret');
    const second = secrets.get('broken.secret');

    // Then it reads as unset, and the log names the key once
    expect([first, second]).toEqual([undefined, undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('broken.secret');
    warn.mockRestore();
  });
});
