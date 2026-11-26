import type { E2eEnvironment, E2eMeta, E2eRun, E2eTest, PageElement, PageSnapshot, RunSummary, Step, StepResult, TestSummary } from '../../pages/e2e/model';
import { DemoHttpError, route } from '../router';
import { ago, emit, HOUR, MINUTE, newId, sleep } from '../util';
import { STORIES, wiUrl } from '../world';

const environments: E2eEnvironment[] = [
  { id: 'local', name: 'Local', description: 'Services running on this machine.', vars: [{ key: 'baseUrl', value: 'http://localhost:5080', secret: false }] },
  {
    id: 'dev',
    name: 'Dev',
    description: 'DEV cluster, reached through the VPN.',
    vars: [
      { key: 'baseUrl', value: 'https://payments.dev.contoso.example', secret: false },
      { key: 'username', value: 'e2e.shopper@contoso.example', secret: false },
      { key: 'password', value: '', secret: true, secretSet: true },
    ],
  },
  { id: 'staging', name: 'Staging', description: 'Staging, for FA tests.', vars: [{ key: 'baseUrl', value: 'https://payments.stg.contoso.example', secret: false }] },
];

const a = (path: string, op: Step['assertions'][number]['op'], expected?: string): Step['assertions'][number] => ({ id: newId('a'), path, op, expected });
const http = (title: string, method: string, url: string, extra: Partial<Step> = {}, body?: string): Step => ({
  id: newId('s'),
  type: 'http',
  title,
  config: { method, url, query: [], headers: [], body: body ? { mode: 'json', text: body } : { mode: 'none', text: '' }, auth: { type: 'bearer', token: '{{token}}' }, followRedirects: true },
  assertions: [],
  extract: [],
  ...extra,
});

const SETTINGS: E2eTest['settings'] = { browser: { headless: true, width: 1366, height: 860, ignoreHttpsErrors: false, channel: 'auto' }, screenshots: 'browser-steps', stopOnFailure: true, defaultTimeoutSec: 30 };

const refundTest: E2eTest = {
  id: 'e2e-refunds',
  name: 'Partial refund reaches billing',
  description: 'A partial refund made through the API is published to billing, stored and shown in the portal.',
  tags: ['refunds', 'smoke'],
  workItem: { id: STORIES.refunds.id, title: STORIES.refunds.title, url: wiUrl(STORIES.refunds.id) },
  vars: [{ key: 'amount', value: '12.50' }],
  steps: [
    http('Sign in', 'POST', '{{baseUrl}}/api/auth/token', { assertions: [a('status', 'eq', '200')], extract: [{ id: newId('x'), name: 'token', path: 'body.access_token' }] }, '{\n  "user": "{{username}}",\n  "password": "{{password}}"\n}'),
    http('Create a partial refund', 'POST', '{{baseUrl}}/api/payments/pay_9213/refunds', { assertions: [a('status', 'eq', '201'), a('body.amount', 'eq', '{{amount}}')], extract: [{ id: newId('x'), name: 'refundId', path: 'body.id' }] }, '{\n  "amount": {{amount}}\n}'),
    {
      id: newId('s'),
      type: 'rabbit-expect',
      title: 'RefundCreated is published',
      config: { connectionId: 'rmq-dev', vhost: 'payments', queue: 'billing.refunds', where: [a('body.refundId', 'eq', '{{refundId}}')] },
      assertions: [],
      extract: [],
      timeoutSec: 60,
    },
    {
      id: newId('s'),
      type: 'mcp',
      title: 'Billing stored the refund',
      config: { server: 'billing-db', tool: 'query', args: '{\n  "sql": "SELECT status FROM refunds WHERE id = \'{{refundId}}\'"\n}' },
      assertions: [a('json.records[0].status', 'eq', 'Settled')],
      extract: [],
      retry: { attempts: 10, intervalSec: 3 },
    },
    { id: newId('s'), type: 'browser', title: 'Open the payment', config: { action: 'navigate', url: '{{baseUrl}}/payments/pay_9213' }, assertions: [], extract: [] },
    { id: newId('s'), type: 'browser', title: 'Refund is listed', config: { action: 'read', selector: 'role=row[name=/Refund/]' }, assertions: [a('text', 'contains', '{{amount}}')], extract: [] },
    http('Cancel the refund (cleanup)', 'DELETE', '{{baseUrl}}/api/refunds/{{refundId}}', { alwaysRun: true, assertions: [a('status', 'lt', '300')] }),
  ],
  settings: SETTINGS,
  createdAt: ago(3 * 24 * HOUR),
  updatedAt: ago(2 * HOUR),
};

const tests: E2eTest[] = [refundTest];
const runs: E2eRun[] = [];

const durations = [420, 380, 90, 3100, 1500, 260, 140];

const PAGE_ELEMENTS: PageElement[] = [
  { tag: 'h1', kind: 'heading', text: 'Payment pay_9213', selector: 'main > h1' },
  { tag: 'h2', kind: 'heading', text: 'Customer', selector: 'section:nth-of-type(1) > h2' },
  { tag: 'dd', kind: 'text', text: 'Fabrikam Ltd', label: 'Name', context: 'Customer', selector: 'xpath=//*[normalize-space(.)="Name"]/following-sibling::*[1]' },
  { tag: 'dd', kind: 'text', text: 'Ava Martin', label: 'Full name', context: 'Primary contact', selector: 'section:nth-of-type(2) > dl > dd:nth-of-type(1)' },
  { tag: 'dd', kind: 'text', text: 'ava.martin@fabrikam.example', label: 'Email', context: 'Primary contact', selector: 'section:nth-of-type(2) > dl > dd:nth-of-type(2)' },
  { tag: 'input', kind: 'field', text: '', value: '12.50', label: 'Refund amount', context: 'Refunds', selector: '#refund-amount' },
  { tag: 'td', kind: 'text', text: 'Refund 12.50 EUR Settled', context: 'Refunds', selector: 'table > tbody > tr:nth-of-type(1) > td:nth-of-type(1)' },
  { tag: 'button', kind: 'button', text: 'Refund', context: 'Refunds', selector: '[data-testid="refund"]' },
  { tag: 'a', kind: 'link', text: 'Back to payments', selector: 'nav > a:nth-of-type(1)' },
];

function results(test: E2eTest, inputs: Record<string, string>): StepResult[] {
  const amount = inputs.amount ?? test.vars.find((v) => v.key === 'amount')?.value ?? '12.50';

  return test.steps.map((s, i) => ({
    stepId: s.id,
    title: s.title,
    type: s.type,
    status: s.disabled ? 'skipped' : 'passed',
    startedAt: ago(60_000 - i * 1000),
    durationMs: durations[i] ?? 200,
    attempts: s.retry ? 3 : 1,
    input: s.type === 'http' ? { method: s.config.method, url: String(s.config.url).replace('{{baseUrl}}', 'https://payments.dev.contoso.example'), headers: { Authorization: '••••••' } } : undefined,
    output:
      s.type === 'http'
        ? { status: s.config.method === 'POST' ? (i === 0 ? 200 : 201) : 204, ok: true, body: i === 1 ? { id: 'rf_5531', amount: Number(amount), status: 'Pending' } : i === 0 ? { access_token: '••••••', expires_in: 3600 } : '' }
        : s.type === 'rabbit-expect'
          ? { message: { routingKey: 'refund.created', body: { refundId: 'rf_5531', amount: Number(amount) } }, scanned: 2 }
          : s.type === 'mcp'
            ? { isError: false, json: { columns: ['status'], rows: [['Settled']], rowCount: 1, records: [{ status: 'Settled' }] } }
            : { url: 'https://payments.dev.contoso.example/payments/pay_9213', title: 'Payment pay_9213', text: s.config.action === 'read' ? `Refund ${amount} EUR Settled` : undefined },
    assertions: s.assertions.map((x) => ({ id: x.id, label: `${x.path} ${x.op} ${x.expected ?? ''}`.trim(), path: x.path, op: x.op, expected: x.expected?.replace('{{amount}}', amount).replace('{{refundId}}', 'rf_5531'), actual: x.expected, passed: true })),
    extracted: Object.fromEntries(s.extract.map((x) => [x.name, x.name === 'token' ? '••••••' : 'rf_5531'])),
    artifacts: [],
    logs: s.retry ? ['Attempt 1 of 10 failed: 1 of 1 assertion(s) failed. Retrying in 3s.', 'Attempt 2 of 10 failed: 1 of 1 assertion(s) failed. Retrying in 3s.'] : [],
    page: s.type === 'browser' ? { elements: PAGE_ELEMENTS.length, truncated: false } : undefined,
  }));
}

function makeRun(test: E2eTest, envId: string, inputs: Record<string, string>, at: number): E2eRun {
  const env = environments.find((e) => e.id === envId) ?? environments[1];

  return {
    id: newId('run'),
    testId: test.id,
    testName: test.name,
    env: { id: env.id, name: env.name, vars: env.vars.map((v) => ({ key: v.key, value: v.secret ? '' : v.value, secret: v.secret })) },
    status: 'passed',
    trigger: 'manual',
    workItem: test.workItem,
    inputs,
    test: structuredClone(test),
    steps: results(test, inputs),
    vars: { refundId: 'rf_5531', token: '••••••' },
    createdAt: at,
    startedAt: at,
    endedAt: at + 7400,
    appVersion: 'demo',
  };
}

runs.push(makeRun(refundTest, 'dev', {}, ago(2 * HOUR)), makeRun(refundTest, 'local', {}, ago(26 * HOUR + 10 * MINUTE)));

const summary = (r: E2eRun): RunSummary => ({
  id: r.id,
  testId: r.testId,
  testName: r.testName,
  envName: r.env.name,
  status: r.status,
  trigger: r.trigger,
  workItem: r.workItem,
  story: r.story,
  createdAt: r.createdAt,
  endedAt: r.endedAt,
  passed: r.steps.filter((s) => s.status === 'passed').length,
  failed: r.steps.filter((s) => s.status === 'failed').length,
  skipped: r.steps.filter((s) => s.status === 'skipped').length,
  total: r.steps.length,
});

const needTest = (id: string): E2eTest => {
  const t = tests.find((x) => x.id === id);
  if (!t) {
    throw new DemoHttpError(404, 'Test not found');
  }

  return t;
};

route('GET', '/api/e2e/tests', (req) => {
  const wi = Number(req.query.get('workItem'));

  return tests
    .filter((t) => !wi || t.workItem?.id === wi || t.story?.id === wi)
    .map((t): TestSummary => {
      const last = runs.filter((r) => r.testId === t.id).sort((x, y) => y.createdAt - x.createdAt)[0];

      return {
        id: t.id,
        name: t.name,
        description: t.description,
        tags: t.tags,
        workItem: t.workItem,
        story: t.story,
        stepCount: t.steps.length,
        stepTypes: [...new Set(t.steps.map((s) => s.type))],
        updatedAt: t.updatedAt,
        lastRun: last && { id: last.id, status: last.status, envName: last.env.name, at: last.createdAt, passed: summary(last).passed, failed: summary(last).failed },
      };
    });
});
route('POST', '/api/e2e/tests', (req) => {
  const t: E2eTest = { ...structuredClone(refundTest), ...req.body, id: newId('e2e'), steps: req.body?.steps ?? [], tags: [], createdAt: Date.now(), updatedAt: Date.now() };
  tests.unshift(t);

  return t;
});
route('GET', '/api/e2e/tests/:id', (req) => needTest(req.params.id));
route('PUT', '/api/e2e/tests/:id', (req) => {
  const t = needTest(req.params.id);
  Object.assign(t, req.body, { id: t.id, updatedAt: Date.now() });

  return t;
});
route('POST', '/api/e2e/tests/:id/duplicate', (req) => {
  const t = { ...structuredClone(needTest(req.params.id)), id: newId('e2e'), name: `${needTest(req.params.id).name} (copy)` };
  tests.unshift(t);

  return t;
});
route('GET', '/api/e2e/tests/:id/definition', (req) => ({ format: 'orrery-e2e-test', version: 1, test: needTest(req.params.id) }));
function startRun(test: E2eTest, envId: string, inputs: Record<string, string>, workItem?: E2eRun['workItem']): E2eRun {
  const run = makeRun(test, envId, inputs, Date.now());
  if (workItem) {
    run.story = test.story ?? test.workItem;
    run.workItem = workItem;
  }
  run.status = 'running';
  run.endedAt = undefined;
  const done = run.steps.map((s) => ({ status: s.status, durationMs: s.durationMs }));
  run.steps.forEach((s) => {
    s.status = 'pending';
    s.durationMs = undefined;
  });
  runs.unshift(run);
  emit('e2e.run', { id: run.id, testId: run.testId, status: run.status });
  void (async () => {
    for (const [i, s] of run.steps.entries()) {
      s.status = 'running';
      emit('e2e.run', { id: run.id, testId: run.testId, status: run.status });
      await sleep(500);
      Object.assign(s, done[i]);
    }
    run.status = 'passed';
    run.endedAt = Date.now();
    emit('e2e.run', { id: run.id, testId: run.testId, status: run.status });
  })();

  return run;
}

route('POST', '/api/e2e/tests/:id/run', (req) => startRun(needTest(req.params.id), req.body?.envId, req.body?.inputs ?? {}));
route('POST', '/api/e2e/workitems/:id/run', (req) => {
  const id = Number(req.params.id);
  const linked = tests.filter((t) => t.workItem?.id === id || t.story?.id === id);
  if (!linked.length) {
    throw new DemoHttpError(404, `#${id} has no end-to-end test yet`);
  }
  const env = environments.find((e) => e.id === req.body?.environment);
  if (!env) {
    throw new DemoHttpError(400, `No E2E environment for ${req.body?.environment}`);
  }

  return { env: { id: env.id, name: env.name }, runs: linked.map((t) => summary(startRun(t, env.id, {}, req.body?.workItem))) };
});
route('GET', '/api/e2e/runs', (req) => {
  const testId = req.query.get('testId');
  const wi = Number(req.query.get('workItem'));

  return runs.filter((r) => (!testId || r.testId === testId) && (!wi || r.workItem?.id === wi || r.story?.id === wi)).map(summary);
});
route('GET', '/api/e2e/runs/:id', (req) => {
  const r = runs.find((x) => x.id === req.params.id);
  if (!r) {
    throw new DemoHttpError(404, 'Run not found');
  }

  return { ...r, active: r.status === 'running' };
});
route('POST', '/api/e2e/recordings', () => {
  throw new DemoHttpError(400, 'Recording drives a real browser, so it is not available in demo mode.');
});
route('GET', '/api/e2e/runs/:id/steps/:stepId/page', (): PageSnapshot => ({
  url: 'https://payments.dev.contoso.example/payments/pay_9213',
  title: 'Payment pay_9213',
  capturedAt: Date.now(),
  total: PAGE_ELEMENTS.length,
  truncated: false,
  elements: PAGE_ELEMENTS,
}));
route('GET', '/api/e2e/runs/:id/export', (req) => `End-to-end test report of ${req.params.id} (the real app exports HTML, Markdown, JUnit, JSON and a zip with screenshots).`);
route('GET', '/api/e2e/environments', () => environments);
route('PUT', '/api/e2e/environments', (req) => {
  environments.splice(0, environments.length, ...(req.body?.environments ?? environments));

  return environments;
});
route('GET', '/api/e2e/meta', (): E2eMeta => ({
  mcpServers: [{ name: 'billing-db', title: 'Billing DB (dev)', state: 'connected', envTag: 'dev', readOnly: true, enabled: true }],
  rabbitConnections: [{ id: 'rmq-dev', name: 'Dev broker', state: 'running' }],
  dynamicVariables: ['$uuid', '$now', '$today', '$timestamp', '$unix', '$randomInt', '$randomString'],
  activeRuns: 0,
}));
route('GET', '/api/e2e/meta/mcp/:name/tools', () => [
  { name: 'query', description: 'Run a SQL query and return columns and rows as JSON.', inputSchema: { properties: { sql: { type: 'string' }, database: { type: 'string' } }, required: ['sql'] }, readOnly: true },
]);
