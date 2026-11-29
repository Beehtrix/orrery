import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../server/db';
import { parseCurl, shellWords } from '../server/e2e/curl';
import { toHtml, toJunit, toMarkdown, toZip } from '../server/e2e/report';
import { e2eRunner, explainError, withPageSetup } from '../server/e2e/runner';
import { recorder } from '../server/e2e/recorder';
import { withRecords } from '../server/e2e/steps';
import {
  environmentValues,
  getRun,
  listEnvironments,
  listRuns,
  listTests,
  runDir,
  saveEnvironments,
  saveTest,
  setEnvironmentSecret,
} from '../server/e2e/store';
import { readPageSnapshot } from '../server/e2e/snapshot';
import { coerce, evaluate, extractValue, getPath, maskSecrets, render } from '../server/e2e/template';
import type { E2eRun, Step } from '../server/e2e/types';
import { zip } from '../server/e2e/zip';
import { environmentFor } from '../server/e2e/routes';
import { e2eAccess } from '../web/src/pages/e2e/access';
import type { TaskActions } from '../web/src/types';
import { urlMatcher } from '../server/e2e/browser';
import { bus } from '../server/events';
import { initVault } from '../server/vault';

// Before the imports, so paths.data (screenshots of the runs) points to the temp folder.
const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const d = fs.mkdtempSync(`${os.tmpdir()}/orrery-e2e-`);
  process.env.ORRERY_DATA = d;

  return d;
});

beforeAll(() => {
  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
});

describe('getPath', () => {
  const data = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {
      items: [
        { id: 1, tags: ['a'] },
        { id: 2, tags: ['b'] },
      ],
      'odd key': true,
    },
  };

  it('reads nested keys, indexes, quoted keys and lengths', () => {
    expect(getPath(data, 'body.items[1].id')).toBe(2);
    expect(getPath(data, 'body.items[-1].id')).toBe(2);
    expect(getPath(data, 'body["odd key"]')).toBe(true);
    expect(getPath(data, 'body.items.length')).toBe(2);
    expect(getPath(data, 'headers.Content-Type')).toBe('application/json');
    expect(getPath(data, '')).toBe(data);
  });

  it('maps the rest of the path over a wildcard', () => {
    expect(getPath(data, 'body.items[*].id')).toEqual([1, 2]);
    expect(getPath(data, 'body.items[*].missing')).toEqual([]);
  });

  it('returns undefined for missing paths', () => {
    expect(getPath(data, 'body.nope.deeper')).toBeUndefined();
    expect(getPath(data, 'status.x')).toBeUndefined();
  });
});

describe('render', () => {
  it('fills variables, paths and dynamic values', () => {
    const vars = { baseUrl: 'http://x', order: { id: 7 }, list: [1, 2] };
    expect(render('{{baseUrl}}/orders/{{ order.id }}', vars)).toBe('http://x/orders/7');
    expect(render('{{list}}', vars)).toBe('[1,2]');
    expect(render('{{$uuid}}', vars)).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number(render('{{$timestamp}}', vars))).toBeGreaterThan(0);
  });

  it('fails on unknown variables instead of sending an empty value', () => {
    expect(() => render('{{nope}}', {})).toThrow(/Unknown variable "nope"/);
  });
});

describe('evaluate', () => {
  const output = { status: 201, body: { name: 'Contoso', items: [{ id: 'a' }, { id: 'b' }], count: '3' } };
  const check = (path: string, op: Parameters<typeof evaluate>[0]['op'], expected?: string, vars: Record<string, unknown> = {}) =>
    evaluate({ id: 'x', path, op, expected }, output, vars);

  it.each([
    ['status', 'eq', '201', true],
    ['status', 'eq', '200', false],
    ['status', 'lt', '300', true],
    ['body.count', 'gte', '3', true],
    ['body.name', 'contains', 'onto', true],
    ['body.name', 'not_contains', 'Fabrikam', true],
    ['body.name', 'matches', '^Con', true],
    ['body.items[*].id', 'contains', 'b', true],
    ['body.items.length', 'eq', '2', true],
    ['body.missing', 'not_exists', undefined, true],
    ['body.name', 'exists', undefined, true],
    ['body.items[0]', 'eq', '{"id":"a"}', true],
  ] as const)('%s %s %s -> %s', (p, op, expected, passed) => {
    expect(check(p, op, expected).passed).toBe(passed);
  });

  it('compares with variables and explains a failure', () => {
    const r = check('body.name', 'eq', '{{expected}}', { expected: 'Fabrikam' });
    expect(r.passed).toBe(false);
    expect(r.message).toBe('Expected body.name equals "Fabrikam", got "Contoso"');
    expect(r.actual).toBe('Contoso');
  });

  it('reports an unknown variable as a failed assertion', () => {
    expect(check('status', 'eq', '{{nope}}').message).toMatch(/Unknown variable/);
  });
});

describe('helpers', () => {
  it('coerces typed text', () => {
    expect(coerce('12')).toBe(12);
    expect(coerce('true')).toBe(true);
    expect(coerce('{"a":1}')).toEqual({ a: 1 });
    expect(coerce('abc')).toBe('abc');
    expect(coerce('{oops')).toBe('{oops');
  });

  it('extracts with an optional regex', () => {
    expect(extractValue({ id: 'x', name: 'id', path: 'headers.location', regex: '/orders/(\\d+)' }, { headers: { location: '/api/orders/42' } })).toBe('42');
    expect(extractValue({ id: 'x', name: 'id', path: 'body.id' }, { body: { id: 5 } })).toBe(5);
  });

  it('masks secret values and auth headers anywhere in the evidence', () => {
    const masked = maskSecrets({ url: 'http://x?key=s3cr3t-value', headers: { Authorization: 'Bearer abc', other: 'ok' }, nested: ['s3cr3t-value'] }, [
      's3cr3t-value',
    ]);
    expect(JSON.stringify(masked)).not.toContain('s3cr3t-value');
    expect(masked.headers.Authorization).toBe('••••••');
    expect(masked.headers.other).toBe('ok');
  });
});

describe('parseCurl', () => {
  it('splits shell words with quotes and continuations', () => {
    expect(shellWords(`curl 'a b' "c \\"d\\"" e\\\n f`)).toEqual(['curl', 'a b', 'c "d"', 'e', 'f']);
  });

  it('reads a DevTools style command', () => {
    const c = parseCurl(`curl 'https://api.example.com/orders?x=1' \\
  -H 'accept: application/json' \\
  -H 'authorization: Bearer tok123' \\
  --data-raw '{"name":"a"}' --compressed`);
    expect(c.method).toBe('POST');
    expect(c.url).toBe('https://api.example.com/orders?x=1');
    expect(c.auth).toEqual({ type: 'bearer', token: 'tok123' });
    expect(c.headers).toEqual([{ key: 'accept', value: 'application/json', enabled: true }]);
    expect(c.body.mode).toBe('json');
    expect(JSON.parse(c.body.text)).toEqual({ name: 'a' });
  });

  it('handles -X, -u, form data and -G', () => {
    expect(parseCurl('curl -X DELETE https://h/x -u me:pw').auth).toEqual({ type: 'basic', username: 'me', password: 'pw' });
    expect(parseCurl('curl https://h/x -d a=1 -d b=2').body).toEqual({ mode: 'form', text: 'a=1\nb=2' });
    const g = parseCurl('curl -G https://h/x -d q=search');
    expect(g.method).toBe('GET');
    expect(g.query).toEqual([{ key: 'q', value: 'search', enabled: true }]);
  });

  it('rejects anything else', () => {
    expect(() => parseCurl('wget http://x')).toThrow(/starts with curl/);
  });
});

describe('withPageSetup', () => {
  const step = (id: string, type: Step['type'], action?: string, disabled?: boolean): Step =>
    ({ id, type, title: id, config: { action }, assertions: [], extract: [], disabled }) as Step;
  const plan = [
    step('api', 'http'),
    step('open', 'browser', 'navigate'),
    step('off', 'browser', 'click', true),
    step('click', 'browser', 'click'),
    step('sql', 'mcp'),
    step('check', 'browser', 'read'),
  ];

  it('brings the browser steps from the nearest Open page before a chosen browser step', () => {
    const { only, replayed } = withPageSetup(plan, ['check']);
    expect(only?.sort()).toEqual(['check', 'click', 'open']);
    expect([...replayed].sort()).toEqual(['click', 'open']);
  });

  it('leaves other steps and steps that open a page alone', () => {
    expect(withPageSetup(plan, ['sql']).only).toEqual(['sql']);
    expect(withPageSetup(plan, ['open']).only).toEqual(['open']);
    expect(withPageSetup(plan, undefined).only).toBeUndefined();
  });
});

describe('explainError', () => {
  it('tells how to get past an untrusted certificate', () => {
    expect(explainError('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x', 'browser', false)).toMatch(/Accept invalid HTTPS certificates/);
    expect(explainError('GET x failed: UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'http', false)).toMatch(/NODE_EXTRA_CA_CERTS/);
    expect(explainError('No response within 30s', 'http', false)).toBe('No response within 30s');
  });
});

describe('withRecords', () => {
  it('matches URLs with globs and regexes', () => {
    expect(urlMatcher('**/dashboard**').test('https://app.contoso.com/en/dashboard?x=1')).toBe(true);
    expect(urlMatcher('https://app.contoso.com/*').test('https://app.contoso.com/home')).toBe(true);
    expect(urlMatcher('https://app.contoso.com/*').test('https://app.contoso.com/a/b')).toBe(false);
    expect(urlMatcher('/\\/home$/').test('https://x/home')).toBe(true);
  });
  it('adds the SQL rows as objects keyed by column', () => {
    expect(withRecords({ columns: ['id', 'status'], rows: [['1', 'Active']], rowCount: 1 })).toEqual({
      columns: ['id', 'status'],
      rows: [['1', 'Active']],
      rowCount: 1,
      records: [{ id: '1', status: 'Active' }],
    });
  });

  it('leaves other shapes alone', () => {
    expect(withRecords({ rows: [{ id: 1 }] })).toEqual({ rows: [{ id: 1 }] });
    expect(withRecords('text')).toBe('text');
  });
});

describe('zip', () => {
  it('writes entries a zip reader can inflate', () => {
    const data = Buffer.from('hello hello hello hello hello');
    const z = zip([{ name: 'a.txt', data }]);
    expect(z.readUInt32LE(0)).toBe(0x04034b50);
    const method = z.readUInt16LE(8);
    const size = z.readUInt32LE(18);
    const nameLen = z.readUInt16LE(26);
    const body = z.subarray(30 + nameLen, 30 + nameLen + size);
    expect((method === 8 ? inflateRawSync(body) : body).toString()).toBe(data.toString());
    expect(z.readUInt32LE(z.length - 22)).toBe(0x06054b50);
  });
});

describe('environments', () => {
  it('starts with local, dev and staging', () => {
    expect(listEnvironments().map((e) => e.id)).toEqual(['local', 'dev', 'staging']);
  });

  it('keeps secrets out of the settings and drops them with their variable', () => {
    saveEnvironments([
      {
        id: 'qa',
        name: 'QA',
        description: '',
        vars: [
          { key: 'baseUrl', value: 'http://qa', secret: false },
          { key: 'token', value: 'leak', secret: true },
        ],
      },
    ]);
    setEnvironmentSecret('qa', 'token', 'tok-secret');
    const listed = listEnvironments().find((e) => e.id === 'qa')!;
    expect(JSON.stringify(listed)).not.toContain('tok-secret');
    expect(JSON.stringify(listed)).not.toContain('leak');
    expect(listed.vars.find((v) => v.key === 'token')).toMatchObject({ secret: true, secretSet: true });
    expect(environmentValues('qa').vars.token).toBe('tok-secret');
    saveEnvironments([{ id: 'qa', name: 'QA', description: '', vars: [{ key: 'baseUrl', value: 'http://qa', secret: false }] }]);
    expect(environmentValues('qa').vars.token).toBeUndefined();
  });

  it('validates variable names', () => {
    expect(() => saveEnvironments([{ name: 'X', vars: [{ key: '1bad', value: '' }] }])).toThrow(/must start with a letter/);
  });
});

describe('runner', () => {
  let server: Server;
  let base: string;
  const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.url === '/orders' && req.method === 'POST') {
          res.writeHead(201, { 'Content-Type': 'application/json', Location: '/orders/42' });
          res.end(JSON.stringify({ id: 42, ...JSON.parse(body || '{}') }));
        } else if (req.url === '/orders/42') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 42, status: 'Active' }));
        } else {
          res.writeHead(404);
          res.end('not found');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    saveEnvironments([
      {
        id: 'test',
        name: 'Test',
        description: '',
        vars: [
          { key: 'baseUrl', value: base, secret: false },
          { key: 'token', value: '', secret: true },
        ],
      },
    ]);
    setEnvironmentSecret('test', 'token', 'super-secret-token');
  });

  afterAll(() => {
    server.close();
  });

  const finished = (id: string): Promise<E2eRun> =>
    new Promise((resolve) => {
      const check = (): void => {
        const r = getRun(id);
        if (!['running', 'waiting'].includes(r.status)) {
          bus.off('event', check);
          resolve(r);
        }
      };
      bus.on('event', check);
      check();
    });

  const http = (title: string, method: string, url: string, extra: Partial<Step> = {}, body?: string): Partial<Step> => ({
    type: 'http',
    title,
    config: {
      method,
      url,
      query: [],
      headers: [],
      body: body ? { mode: 'json', text: body } : { mode: 'none', text: '' },
      auth: { type: 'bearer', token: '{{token}}' },
      followRedirects: true,
    },
    ...extra,
  });

  it('chains steps through extracted variables, asserts and masks the secret', async () => {
    const test = saveTest({
      name: 'Order lifecycle',
      vars: [{ key: 'customer', value: 'Contoso' }],
      steps: [
        http(
          'Create order',
          'POST',
          '{{baseUrl}}/orders',
          {
            assertions: [{ id: 'a1', path: 'status', op: 'eq', expected: '201' }],
            extract: [{ id: 'x1', name: 'orderId', path: 'body.id' }],
          },
          '{"customer":"{{customer}}"}',
        ),
        { type: 'set', title: 'Remember', config: { vars: [{ key: 'expectedStatus', value: 'Active' }] } },
        http('Read order', 'GET', '{{baseUrl}}/orders/{{orderId}}', {
          assertions: [{ id: 'a2', path: 'body.status', op: 'eq', expected: '{{expectedStatus}}' }],
        }),
        {
          type: 'command',
          title: 'Echo',
          config: { command: process.platform === 'win32' ? 'Write-Output ok' : 'echo ok' },
          assertions: [{ id: 'a3', path: 'stdout', op: 'contains', expected: 'ok' }],
        },
      ] as Step[],
    });
    const run = await finished(e2eRunner.start(test.id, { envId: 'test', inputs: { customer: 'Fabrikam' } }).id);
    expect(run.status).toBe('passed');
    expect(run.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
    expect(run.vars.orderId).toBe(42);
    expect(seen.find((s) => s.method === 'POST')?.body).toBe('{"customer":"Fabrikam"}');
    expect(seen[0].auth).toBe('Bearer super-secret-token');
    expect(JSON.stringify(run)).not.toContain('super-secret-token');
    expect(listTests()[0].lastRun).toMatchObject({ id: run.id, status: 'passed', passed: 4 });

    const html = toHtml(run);
    expect(html).toContain('Order lifecycle');
    expect(html).not.toContain('super-secret-token');
    expect(toMarkdown(run)).toContain('| 1 | Create order | HTTP request | ✅ passed |');
    expect(toJunit(run)).toContain('tests="4" failures="0"');
    expect(toZip(run).readUInt32LE(0)).toBe(0x04034b50);
  });

  it('stops after a failure but still runs cleanup steps', async () => {
    const test = saveTest({
      name: 'Failing',
      steps: [
        http('Missing', 'GET', '{{baseUrl}}/nope', { assertions: [{ id: 'a', path: 'status', op: 'eq', expected: '200' }] }),
        { type: 'wait', title: 'Never', config: { seconds: 0 } },
        { type: 'wait', title: 'Cleanup', config: { seconds: 0 }, alwaysRun: true },
      ] as Step[],
    });
    const run = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
    expect(run.status).toBe('failed');
    expect(run.steps.map((s) => s.status)).toEqual(['failed', 'skipped', 'passed']);
    expect(run.steps[0].assertions[0].message).toBe('Expected status equals 200, got 404');
    expect(toJunit(run)).toContain('<failure message="1 of 1 assertion(s) failed">');
  });

  it('retries until the assertions pass, then gives up with the last error', async () => {
    const test = saveTest({
      name: 'Retry',
      steps: [
        {
          type: 'set',
          title: 'Never true',
          config: { vars: [{ key: 'x', value: '1' }] },
          assertions: [{ id: 'a', path: 'x', op: 'eq', expected: '2' }],
          retry: { attempts: 3, intervalSec: 0 },
        },
      ] as Step[],
    });
    const run = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
    expect(run.steps[0].attempts).toBe(3);
    expect(run.steps[0].logs.filter((l) => l.startsWith('Attempt'))).toHaveLength(2);
  });

  it('runs only the chosen steps and waits for a manual decision', async () => {
    const test = saveTest({
      name: 'Manual',
      steps: [
        { type: 'wait', title: 'Skipped', config: { seconds: 0 } },
        { type: 'manual', title: 'Look at the email', config: { instructions: 'Check the inbox' } },
      ] as Step[],
    });
    const started = e2eRunner.start(test.id, { envId: 'test', only: [test.steps[1].id] });
    await new Promise((r) => setTimeout(r, 50));
    expect(getRun(started.id).status).toBe('waiting');
    e2eRunner.decide(started.id, test.steps[1].id, {
      passed: false,
      note: 'Not received',
      images: [{ mimeType: 'image/png', data: Buffer.from('png').toString('base64') }],
    });
    const run = await finished(started.id);
    expect(run.trigger).toBe('partial');
    expect(run.steps[0].status).toBe('skipped');
    expect(run.steps[1]).toMatchObject({ status: 'failed', manual: { passed: false, note: 'Not received' } });
    expect(run.steps[1].artifacts).toHaveLength(1);
    expect(listRuns({ testId: test.id })[0]).toMatchObject({ failed: 1, skipped: 1 });
  });

  it('cancels a run', async () => {
    const test = saveTest({ name: 'Long', steps: [{ type: 'wait', title: 'Long wait', config: { seconds: 60 } }] as Step[] });
    const started = e2eRunner.start(test.id, { envId: 'test' });
    await new Promise((r) => setTimeout(r, 50));
    e2eRunner.cancel(started.id);
    const run = await finished(started.id);
    expect(run.status).toBe('cancelled');
  });

  it("lists a task's tests on its story and records a test task's run on that task", async () => {
    // Given a test designed on dev task 501 of story 500
    const test = saveTest({
      name: 'Task test',
      workItem: { id: 501, title: 'Implement refunds' },
      story: { id: 500, title: 'Refunds' },
      steps: [{ type: 'wait', title: 'Quick', config: { seconds: 0 } }] as Step[],
    });

    // Then the story lists it with the task's own tests
    expect(listTests(500).map((t) => t.id)).toEqual([test.id]);
    expect(listTests(501).map((t) => t.id)).toEqual([test.id]);

    // When the Technical test task 502 runs it
    const run = await finished(e2eRunner.start(test.id, { envId: 'test', workItem: { id: 502, title: 'Technical test' } }).id);

    // Then the run is evidence of task 502 and still listed on the story
    expect(run.workItem).toEqual({ id: 502, title: 'Technical test' });
    expect(run.story?.id).toBe(500);
    expect(listRuns({ workItemId: 502 }).map((r) => r.id)).toEqual([run.id]);
    expect(listRuns({ workItemId: 500 }).map((r) => r.id)).toContain(run.id);
  });

  // Starts a real browser (Edge on Windows, the image's Chromium in Docker): ORRERY_E2E_BROWSER=1 npx vitest run test/e2e.test.ts
  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')(
    'pauses an Open page step that the app redirects to its sign-in, then goes on from that page',
    { timeout: 60_000 },
    async () => {
      // Like the partner portal: the page loads, its API answers 401, its script redirects to the identity provider.
      const site = createServer((req, res) => {
        const signedIn = /session=ok/.test(req.headers.cookie ?? '');
        if (req.url === '/bff/user') {
          res.writeHead(signedIn ? 200 : 401, { 'Content-Type': 'application/json' });
          res.end(signedIn ? '{"name":"me"}' : '{}');
        } else if (req.url?.startsWith('/oidc/done')) {
          res.writeHead(302, { 'Set-Cookie': 'session=ok; Path=/', Location: '/partners/araxco/profile' });
          res.end();
        } else if (req.url?.startsWith('/oidc/hrd')) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<title>Sign in</title><button>Continue with Microsoft</button>');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            `<title>Profile</title><h1>Loading</h1><script>fetch('/bff/user').then(r => { if (r.status === 401) { setTimeout(() => location.href = '/oidc/hrd?ReturnUrl=' + encodeURIComponent(location.pathname), 300); } else { document.querySelector('h1').textContent = 'Profile'; } })</script>`,
          );
        }
      });
      await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      saveEnvironments([
        ...listEnvironments().filter((e) => e.id !== 'portal'),
        { id: 'portal', name: 'Portal', description: '', vars: [{ key: 'baseUrl', value: url, secret: false }] },
      ]);
      try {
        const test = saveTest({
          name: 'Protected page',
          steps: [
            { type: 'browser', title: 'Open the profile', config: { action: 'navigate', url: '{{baseUrl}}/partners/araxco/profile' } },
            {
              type: 'browser',
              title: 'Profile shows',
              config: { action: 'read', selector: 'h1' },
              assertions: [{ id: 'a', path: 'text', op: 'eq', expected: 'Profile' }],
            },
          ] as Step[],
        });
        const first = e2eRunner.start(test.id, { envId: 'portal' });
        for (let i = 0; i < 150 && getRun(first.id).status !== 'waiting'; i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(getRun(first.id).steps[0].signIn).toMatchObject({ waiting: true });
        await e2eRunner.liveInput(first.id, { type: 'navigate', url: `${url}/oidc/done` });
        const done = await finished(first.id);
        expect(done.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
        expect(done.steps[0].output).toMatchObject({ url: `${url}/partners/araxco/profile` });

        const second = await finished(e2eRunner.start(test.id, { envId: 'portal' }).id);
        expect(second.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
        expect(second.steps[0].signIn).toBeUndefined();
      } finally {
        site.close();
      }
    },
  );

  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')(
    'keeps the elements of the page so checks can be picked, with selectors that find exactly them',
    { timeout: 60_000 },
    async () => {
      const page = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<title>Profile</title><main>
<section><h2>Company</h2><dl><dt>Full name</dt><dd>Araxco Ltd</dd></dl></section>
<section><h2>Primary contact</h2><dl><dt>Full name</dt><dd>Jordan Lee</dd><dt>Email</dt><dd>jordan@example.com</dd></dl>
<label for="phone">Phone</label><input id="phone" value="555-0100"><input type="password" name="pw" value="hunter2">
<button class="b1">Edit contact</button></section>
<div style="display:none">Hidden text</div></main>`);
      });
      await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
      try {
        const test = saveTest({
          name: 'Snapshot',
          vars: [{ key: 'site', value: url }],
          steps: [
            { type: 'browser', title: 'Open', config: { action: 'navigate', url: '{{site}}/' } },
            // No element: the assertion looks at all the text of the page.
            {
              type: 'browser',
              title: 'Whole page',
              config: { action: 'read' },
              assertions: [{ id: 'a', path: 'text', op: 'contains', expected: 'Jordan Lee' }],
            },
          ] as Step[],
        });
        const run = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
        expect(run.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
        expect(run.steps[0].page?.elements).toBeGreaterThan(5);
        const snapshot = readPageSnapshot(runDir(run.id), run.steps[0].stepId)!;
        expect(JSON.stringify(snapshot)).not.toMatch(/Hidden text|hunter2/);
        const name = snapshot.elements.find((e) => e.text === 'Jordan Lee')!;
        expect(name).toMatchObject({ kind: 'text', label: 'Full name', context: 'Primary contact' });
        // The company has a "Full name" too: the selector must still point at the primary contact's.
        const other = snapshot.elements.find((e) => e.text === 'Araxco Ltd')!;
        expect(name.selector).not.toBe(other.selector);
        // A value with a unique label is found through the label, which survives layout changes.
        expect(snapshot.elements.find((e) => e.text === 'jordan@example.com')).toMatchObject({ label: 'Email', selector: expect.stringMatching(/^xpath=/) });
        expect(snapshot.elements.find((e) => e.text === 'Phone')?.label).toBeUndefined();
        expect(snapshot.elements.find((e) => e.value === '555-0100')).toMatchObject({ kind: 'field', label: 'Phone', selector: '#phone' });
        expect(snapshot.elements.find((e) => e.text === 'Edit contact')?.kind).toBe('button');

        // A step with that selector asserts on the text, wherever the label is.
        const check = saveTest({
          name: 'Picked check',
          vars: [{ key: 'site', value: url }],
          steps: [
            { type: 'browser', title: 'Open', config: { action: 'navigate', url: '{{site}}/' } },
            {
              type: 'browser',
              title: 'Contact name',
              config: { action: 'read', selector: name.selector },
              assertions: [{ id: 'b', path: 'text', op: 'eq', expected: 'Jordan Lee' }],
            },
          ] as Step[],
        });
        const picked = await finished(e2eRunner.start(check.id, { envId: 'test' }).id);
        expect(picked.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
      } finally {
        page.close();
      }
    },
  );

  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')(
    'keeps the page of a script-rendered app once it shows, with selectors anchored to a stable id',
    { timeout: 60_000 },
    async () => {
      // Like the partner portal: an empty shell at `load`, the content comes from an API a moment later.
      const page = createServer((req, res) => {
        if (req.url === '/api/profile') {
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"name":"Jordan Lee"}');
          }, 800);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<title></title><div id="app"></div><script>fetch('/api/profile').then(r => r.json()).then(p => {
document.title = 'Show Partner';
document.getElementById('app').innerHTML = '<div><div><div id="test-admin-primarycontact-block"><h4>Primary Contact</h4><div><div><div><address><span>' + p.name + '</span><span>mail</span></address></div></div></div></div></div></div><div><address><span>Other</span></address></div>';
});</script>`);
      });
      await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
      try {
        const test = saveTest({
          name: 'Rendered later',
          vars: [{ key: 'site', value: url }],
          steps: [
            { type: 'browser', title: 'Open', config: { action: 'navigate', url: '{{site}}/' } },
            { type: 'browser', title: 'Whole page', config: { action: 'read' }, assertions: [{ id: 'a', path: 'visible', op: 'eq', expected: 'true' }] },
          ] as Step[],
        });
        const run = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
        expect(run.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
        const snapshot = readPageSnapshot(runDir(run.id), run.steps[0].stepId)!;
        expect(snapshot.title).toBe('Show Partner');
        const name = snapshot.elements.find((e) => e.text === 'Jordan Lee')!;
        expect(name).toMatchObject({ context: 'Primary Contact' });
        expect(name.selector).toMatch(/^#test-admin-primarycontact-block /);
      } finally {
        page.close();
      }
    },
  );

  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')('records what a person does in the live browser as steps that replay', { timeout: 90_000 }, async () => {
    const page = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<title>Greeter</title><body style="margin:0">
<input id="name" aria-label="Your name" style="position:absolute;left:10px;top:10px;width:200px;height:30px">
<button style="position:absolute;left:10px;top:60px;width:120px;height:30px" onclick="document.getElementById('out').textContent='Hello '+document.getElementById('name').value">Greet</button>
<p id="out" style="position:absolute;left:10px;top:100px;margin:0;width:300px;height:30px"></p></body>`);
    });
    await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
    saveEnvironments([
      ...listEnvironments().filter((e) => e.id !== 'greeter'),
      { id: 'greeter', name: 'Greeter', description: '', vars: [{ key: 'baseUrl', value: url, secret: false }] },
    ]);
    const test = saveTest({ name: 'Recorded' });
    const rec = await recorder.start({ testId: test.id, envId: 'greeter', url: '{{baseUrl}}/' });
    try {
      await recorder.input(rec.id, { type: 'click', x: 50, y: 25 });
      await recorder.input(rec.id, { type: 'type', text: 'Arax' });
      await recorder.input(rec.id, { type: 'click', x: 50, y: 75 });
      await new Promise((r) => setTimeout(r, 300));
      recorder.setMode(rec.id, 'check');
      await recorder.input(rec.id, { type: 'click', x: 50, y: 115 });
      const done = await recorder.finish(rec.id);
      expect(done.steps.map((s) => (s.config as { action: string }).action)).toEqual(['navigate', 'fill', 'click', 'read']);
      expect(done.steps[0].config).toMatchObject({ url: '{{baseUrl}}/' });
      expect(done.steps[1].config).toMatchObject({ selector: '#name', value: 'Arax' });
      expect(done.steps[3].assertions[0]).toMatchObject({ path: 'text', op: 'eq', expected: 'Hello Arax' });

      // The recording replays as a test.
      saveTest({ steps: done.steps }, test.id);
      const run = await finished(e2eRunner.start(test.id, { envId: 'greeter' }).id);
      expect(run.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed']);

      // Running only the check replays the steps that reach its page.
      const partial = await finished(e2eRunner.start(test.id, { envId: 'greeter', only: [done.steps[3].id] }).id);
      expect(partial.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
      expect(partial.steps[0].logs).toContain('Replayed to reach the page of the chosen step');
    } finally {
      await recorder.close(rec.id);
      page.close();
    }
  });

  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')('waits for a sign-in in the live browser, then reuses it in the next run', { timeout: 60_000 }, async () => {
    const site = createServer((req, res) => {
      const signedIn = /session=ok/.test(req.headers.cookie ?? '');
      if (req.url === '/app') {
        res.writeHead(signedIn ? 200 : 302, signedIn ? { 'Content-Type': 'text/html' } : { Location: '/login' });
        res.end(signedIn ? '<title>App</title><h1>Dashboard</h1>' : '');
      } else if (req.url === '/sso-done') {
        res.writeHead(302, { 'Set-Cookie': 'session=ok; Path=/; Max-Age=3600', Location: '/app' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<title>Sign in</title><input type="password">');
      }
    });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    try {
      const test = saveTest({
        name: 'Sign-in',
        vars: [{ key: 'site', value: url }],
        steps: [
          {
            type: 'browser',
            title: 'Sign in',
            config: { action: 'login', url: '{{site}}/app', doneSelector: 'text=Dashboard' },
            assertions: [{ id: 'a', path: 'title', op: 'eq', expected: 'App' }],
          },
        ] as Step[],
      });
      const first = e2eRunner.start(test.id, { envId: 'test' });
      for (let i = 0; i < 100 && getRun(first.id).status !== 'waiting'; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(getRun(first.id).steps[0].signIn).toMatchObject({ waiting: true });
      expect(await e2eRunner.liveFrame(first.id)).toMatchObject({ title: 'Sign in' });
      // The person finishes the sign-in in the live view (here: the identity provider sets the cookie).
      await e2eRunner.liveInput(first.id, { type: 'navigate', url: `${url}/sso-done` });
      const done = await finished(first.id);
      expect(done.steps[0]).toMatchObject({ status: 'passed', signIn: { reused: false, saved: true } });
      expect(listEnvironments().find((e) => e.id === 'test')?.signIn?.sites).toContain('127.0.0.1');

      const second = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
      expect(second.steps[0]).toMatchObject({ status: 'passed', signIn: { reused: true } });
    } finally {
      site.close();
    }
  });

  // Starts a real browser (Edge on Windows, the image's Chromium in Docker): ORRERY_E2E_BROWSER=1 npx vitest run test/e2e.test.ts
  it.runIf(process.env.ORRERY_E2E_BROWSER === '1')('drives a browser and keeps screenshots as evidence', { timeout: 60_000 }, async () => {
    const page = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<title>Shop</title><input id="q"><button onclick="document.getElementById(\'out\').textContent = \'Hello \' + document.getElementById(\'q\').value">Go</button><p id="out"></p>',
      );
    });
    await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
    try {
      const test = saveTest({
        name: 'Browser',
        vars: [{ key: 'site', value: url }],
        steps: [
          {
            type: 'browser',
            title: 'Open',
            config: { action: 'navigate', url: '{{site}}' },
            assertions: [{ id: 'a', path: 'title', op: 'eq', expected: 'Shop' }],
          },
          { type: 'browser', title: 'Type', config: { action: 'fill', selector: '#q', value: 'world' } },
          { type: 'browser', title: 'Click', config: { action: 'click', selector: 'text=Go' } },
          {
            type: 'browser',
            title: 'Check',
            config: { action: 'read', selector: '#out' },
            assertions: [{ id: 'b', path: 'text', op: 'eq', expected: 'Hello world' }],
            extract: [{ id: 'x', name: 'greeting', path: 'text' }],
          },
        ] as Step[],
      });
      const run = await finished(e2eRunner.start(test.id, { envId: 'test' }).id);
      expect(run.error).toBeUndefined();
      expect(run.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
      expect(run.vars.greeting).toBe('Hello world');
      expect(run.steps.every((s) => s.artifacts.length === 1)).toBe(true);
      expect(toHtml(run)).toContain('data:image/png;base64,');
    } finally {
      page.close();
    }
  });
});

describe('environmentFor', () => {
  const envs = [
    { id: 'local', name: 'Local' },
    { id: 'acme-dev', name: 'Acme DEV' },
    { id: 'stg', name: 'Acme staging' },
  ];

  it('picks the environment of a Technical test (dev) and an FA test (staging) by id or name', () => {
    expect(environmentFor('dev', envs)?.id).toBe('acme-dev');
    expect(environmentFor('staging', envs)?.id).toBe('stg');
    expect(environmentFor('dev', [{ id: 'dev', name: 'Anything' }, ...envs])?.id).toBe('dev');
    expect(environmentFor('dev', [{ id: 'local', name: 'Local' }])).toBeUndefined();
  });
});

describe('e2eAccess', () => {
  const task = { type: 'Task' };
  const open = { implement: true, test: ['local', 'dev', 'staging'], deploy: ['stg', 'prd'] } as TaskActions;
  const closed = { ...open, implement: false };
  const none = { implement: false, test: [], deploy: [] } as TaskActions;

  it('offers the designer on stories, bugs, open dev tasks and tasks that already have tests', () => {
    expect(e2eAccess({ type: 'User Story' }, undefined, undefined)).toEqual({ kind: 'design' });
    expect(e2eAccess({ type: 'Bug' }, undefined, undefined)).toEqual({ kind: 'design' });
    expect(e2eAccess(task, open, undefined)).toEqual({ kind: 'design' });
    expect(e2eAccess(task, closed, { count: 1 })).toEqual({ kind: 'design' });
  });

  it("lets Technical and FA test tasks run their story's tests", () => {
    expect(e2eAccess(task, { ...none, test: ['dev'] }, undefined)).toEqual({ kind: 'run', environment: 'dev' });
    expect(e2eAccess(task, { ...none, test: ['staging'] }, undefined)).toEqual({ kind: 'run', environment: 'staging' });
  });

  it('offers nothing on deploy, bookkeeping, closed tasks without tests and context rows', () => {
    expect(e2eAccess(task, { ...none, deploy: ['stg'] }, undefined)).toBeUndefined();
    expect(e2eAccess(task, none, undefined)).toBeUndefined();
    expect(e2eAccess(task, closed, undefined)).toBeUndefined();
    expect(e2eAccess({ type: 'User Story', context: true }, undefined, undefined)).toBeUndefined();
  });
});
