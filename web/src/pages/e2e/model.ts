import type { LucideIcon } from 'lucide-react';
import {
  BracesIcon,
  CameraIcon,
  ClockIcon,
  CodeIcon,
  DatabaseIcon,
  EyeIcon,
  GlobeIcon,
  LogInIcon,
  HandIcon,
  KeyboardIcon,
  LinkIcon,
  MailCheckIcon,
  MousePointerClickIcon,
  PlugIcon,
  SendIcon,
  SquareTerminalIcon,
  TextCursorInputIcon,
  VariableIcon,
} from 'lucide-react';
import type { BadgeVariant } from '@/components/ui/badge';

export type StepType = 'http' | 'browser' | 'mcp' | 'rabbit-publish' | 'rabbit-expect' | 'command' | 'wait' | 'set' | 'manual';
export type AssertionOp = 'eq' | 'neq' | 'contains' | 'not_contains' | 'matches' | 'exists' | 'not_exists' | 'gt' | 'gte' | 'lt' | 'lte';

export interface Assertion {
  id: string;
  path: string;
  op: AssertionOp;
  expected?: string;
  label?: string;
}

export interface Extraction {
  id: string;
  name: string;
  path: string;
  regex?: string;
}

export interface KeyValue {
  key: string;
  value: string;
  enabled?: boolean;
}

export interface HttpConfig {
  method: string;
  url: string;
  query: KeyValue[];
  headers: KeyValue[];
  body: { mode: 'none' | 'json' | 'text' | 'form'; text: string };
  auth: { type: 'none' | 'bearer' | 'basic'; token?: string; username?: string; password?: string };
  followRedirects: boolean;
}

export type BrowserAction =
  'navigate' | 'login' | 'click' | 'fill' | 'select' | 'check' | 'uncheck' | 'press' | 'hover' | 'wait' | 'waitUrl' | 'read' | 'screenshot' | 'evaluate';

export interface BrowserConfig {
  action: BrowserAction;
  url?: string;
  selector?: string;
  value?: string;
  key?: string;
  script?: string;
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
  fullPage?: boolean;
  doneUrl?: string;
  doneSelector?: string;
  keepSession?: boolean;
  signIn?: 'auto' | 'off';
}

export interface McpConfig {
  server: string;
  tool: string;
  args: string;
}

export interface RabbitPublishConfig {
  connectionId: string;
  vhost: string;
  exchange: string;
  routingKey: string;
  payload: string;
  headers: string;
  contentType: string;
}

export interface RabbitExpectConfig {
  connectionId: string;
  vhost: string;
  queue: string;
  where: Assertion[];
}

export interface Step {
  id: string;
  type: StepType;
  title: string;
  notes?: string;
  disabled?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  config: any;
  assertions: Assertion[];
  extract: Extraction[];
  retry?: { attempts: number; intervalSec: number };
  timeoutSec?: number;
  continueOnFail?: boolean;
  alwaysRun?: boolean;
}

export interface TestSettings {
  browser: { headless: boolean; width: number; height: number; ignoreHttpsErrors: boolean; channel: 'auto' | 'chromium' | 'msedge' };
  screenshots: 'browser-steps' | 'failures';
  stopOnFailure: boolean;
  defaultTimeoutSec: number;
}

export interface WorkItemRef {
  id: number;
  title?: string;
  url?: string;
}

/** A work item handed to the E2E page; a task carries its user story or bug. */
export interface WorkItemHandoff extends WorkItemRef {
  story?: WorkItemRef;
}

export interface E2eTest {
  id: string;
  name: string;
  description: string;
  tags: string[];
  workItem?: WorkItemRef;
  story?: WorkItemRef;
  vars: KeyValue[];
  steps: Step[];
  settings: TestSettings;
  createdAt: number;
  updatedAt: number;
}

export interface EnvVar {
  key: string;
  value: string;
  secret: boolean;
  secretSet?: boolean;
}

export interface E2eEnvironment {
  id: string;
  name: string;
  description: string;
  vars: EnvVar[];
  /** Sign-in kept by a sign-in step, reused by the next runs. */
  signIn?: { savedAt: number; sites: string[] };
}

export type StepStatus = 'pending' | 'running' | 'waiting' | 'passed' | 'failed' | 'skipped';
export type RunStatus = 'running' | 'waiting' | 'passed' | 'failed' | 'cancelled' | 'error';

export interface AssertionResult {
  id: string;
  label: string;
  path: string;
  op: AssertionOp;
  expected?: string;
  actual: unknown;
  passed: boolean;
  message?: string;
}

export interface Artifact {
  file: string;
  kind: 'screenshot' | 'attachment';
  mimeType: string;
  caption?: string;
  at: number;
}

export interface StepResult {
  stepId: string;
  title: string;
  type: StepType;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  attempts: number;
  input?: unknown;
  output?: unknown;
  assertions: AssertionResult[];
  extracted: Record<string, unknown>;
  artifacts: Artifact[];
  logs: string[];
  error?: string;
  manual?: { instructions: string; passed?: boolean; note?: string; at?: number };
  signIn?: { url: string; waiting: boolean; reused?: boolean; saved?: boolean };
  /** Browser steps: the elements of the page after the step were kept. */
  page?: { elements: number; truncated: boolean };
}

export interface E2eRun {
  id: string;
  testId: string;
  testName: string;
  env: { id: string; name: string; vars: { key: string; value: string; secret: boolean }[] };
  status: RunStatus;
  trigger: 'manual' | 'partial';
  workItem?: WorkItemRef;
  story?: WorkItemRef;
  inputs: Record<string, string>;
  test: E2eTest;
  steps: StepResult[];
  vars: Record<string, unknown>;
  createdAt: number;
  startedAt: number;
  endedAt?: number;
  error?: string;
  appVersion: string;
  postedToWorkItemAt?: number;
  active?: boolean;
}

export interface TestSummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
  workItem?: WorkItemRef;
  story?: WorkItemRef;
  stepCount: number;
  stepTypes: StepType[];
  updatedAt: number;
  lastRun?: { id: string; status: RunStatus; envName: string; at: number; passed: number; failed: number };
}

export interface RunSummary {
  id: string;
  testId: string;
  testName: string;
  envName: string;
  status: RunStatus;
  trigger: 'manual' | 'partial';
  workItem?: WorkItemRef;
  story?: WorkItemRef;
  createdAt: number;
  endedAt?: number;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}

/** One visible element of a page a browser step saw, with a selector that finds exactly it. */
export interface PageElement {
  tag: string;
  kind: 'text' | 'field' | 'button' | 'link' | 'heading';
  text: string;
  value?: string;
  label?: string;
  context?: string;
  selector: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  capturedAt: number;
  total: number;
  truncated: boolean;
  elements: PageElement[];
}

/** A browser step of the test whose page was kept by a run: where elements can be picked from. */
export interface PageSource {
  stepId: string;
  title: string;
  runId: string;
  index: number;
  elements: number;
}

export interface E2eMeta {
  mcpServers: { name: string; title?: string; state: string; envTag: string; readOnly: boolean; enabled: boolean }[];
  rabbitConnections: { id: string; name: string; state: string }[];
  dynamicVariables: string[];
  activeRuns: number;
}

export const newId = (): string => (crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^a-z0-9]/gi, '').slice(0, 16);

export const RUN_STATUS: Record<RunStatus, { label: string; variant: BadgeVariant }> = {
  running: { label: 'Running', variant: 'info' },
  waiting: { label: 'Needs you', variant: 'warning' },
  passed: { label: 'Passed', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
  cancelled: { label: 'Cancelled', variant: 'secondary' },
  error: { label: 'Error', variant: 'destructive' },
};

export const STEP_STATUS: Record<StepStatus, { label: string; variant: BadgeVariant; dot: string }> = {
  pending: { label: 'Pending', variant: 'outline', dot: 'bg-muted-foreground/40' },
  running: { label: 'Running', variant: 'info', dot: 'bg-sky-500 animate-pulse' },
  waiting: { label: 'Needs you', variant: 'warning', dot: 'bg-amber-500 animate-pulse' },
  passed: { label: 'Passed', variant: 'success', dot: 'bg-emerald-500' },
  failed: { label: 'Failed', variant: 'destructive', dot: 'bg-destructive' },
  skipped: { label: 'Skipped', variant: 'secondary', dot: 'bg-muted-foreground/30' },
};

export const OPS: { op: AssertionOp; label: string; needsValue: boolean }[] = [
  { op: 'eq', label: 'equals', needsValue: true },
  { op: 'neq', label: 'does not equal', needsValue: true },
  { op: 'contains', label: 'contains', needsValue: true },
  { op: 'not_contains', label: 'does not contain', needsValue: true },
  { op: 'matches', label: 'matches regex', needsValue: true },
  { op: 'exists', label: 'exists', needsValue: false },
  { op: 'not_exists', label: 'does not exist', needsValue: false },
  { op: 'gt', label: '>', needsValue: true },
  { op: 'gte', label: '>=', needsValue: true },
  { op: 'lt', label: '<', needsValue: true },
  { op: 'lte', label: '<=', needsValue: true },
];

/** Category colors of the canvas nodes (like n8n's node families). */
export const TYPE_STYLE: Record<StepType, { label: string; color: string; ring: string }> = {
  http: { label: 'HTTP request', color: 'text-sky-500 bg-sky-500/10', ring: 'border-sky-500/50' },
  browser: { label: 'Browser', color: 'text-violet-500 bg-violet-500/10', ring: 'border-violet-500/50' },
  mcp: { label: 'MCP tool', color: 'text-emerald-500 bg-emerald-500/10', ring: 'border-emerald-500/50' },
  'rabbit-publish': { label: 'Publish message', color: 'text-orange-500 bg-orange-500/10', ring: 'border-orange-500/50' },
  'rabbit-expect': { label: 'Expect message', color: 'text-orange-500 bg-orange-500/10', ring: 'border-orange-500/50' },
  command: { label: 'Command', color: 'text-slate-500 bg-slate-500/10', ring: 'border-slate-500/50' },
  wait: { label: 'Wait', color: 'text-zinc-500 bg-zinc-500/10', ring: 'border-zinc-500/50' },
  set: { label: 'Set variables', color: 'text-pink-500 bg-pink-500/10', ring: 'border-pink-500/50' },
  manual: { label: 'Manual check', color: 'text-amber-500 bg-amber-500/10', ring: 'border-amber-500/50' },
};

export const BROWSER_ACTIONS: { action: BrowserAction; label: string; icon: LucideIcon; hint: string }[] = [
  { action: 'navigate', label: 'Open page', icon: GlobeIcon, hint: 'Opens a URL' },
  { action: 'login', label: 'Sign in', icon: LogInIcon, hint: 'You sign in in a live view (SSO, MFA); kept for the next runs' },
  { action: 'click', label: 'Click', icon: MousePointerClickIcon, hint: 'Clicks an element' },
  { action: 'fill', label: 'Fill field', icon: TextCursorInputIcon, hint: 'Types into an input' },
  { action: 'select', label: 'Select option', icon: TextCursorInputIcon, hint: 'Picks an option of a <select>' },
  { action: 'check', label: 'Check', icon: MousePointerClickIcon, hint: 'Ticks a checkbox' },
  { action: 'uncheck', label: 'Uncheck', icon: MousePointerClickIcon, hint: 'Unticks a checkbox' },
  { action: 'press', label: 'Press key', icon: KeyboardIcon, hint: 'Presses a key, e.g. Enter' },
  { action: 'hover', label: 'Hover', icon: MousePointerClickIcon, hint: 'Moves the mouse over an element' },
  { action: 'wait', label: 'Wait for element', icon: ClockIcon, hint: 'Waits until an element shows (or hides)' },
  { action: 'waitUrl', label: 'Wait for URL', icon: LinkIcon, hint: 'Waits until the page URL matches' },
  { action: 'read', label: 'Check element', icon: EyeIcon, hint: 'Reads an element to assert on its text, value or visibility' },
  { action: 'screenshot', label: 'Screenshot', icon: CameraIcon, hint: 'Takes a screenshot as evidence' },
  { action: 'evaluate', label: 'Run script', icon: CodeIcon, hint: 'Runs JavaScript in the page and returns a value' },
];

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  type: StepType;
  make: () => Omit<Step, 'id'>;
}

const base = (type: StepType, title: string, config: unknown, assertions: Omit<Assertion, 'id'>[] = []): Omit<Step, 'id'> => ({
  type,
  title,
  config,
  assertions: assertions.map((a) => ({ ...a, id: newId() })),
  extract: [],
});

export const EMPTY_HTTP: HttpConfig = {
  method: 'GET',
  url: '{{baseUrl}}/',
  query: [],
  headers: [],
  body: { mode: 'none', text: '' },
  auth: { type: 'none' },
  followRedirects: true,
};

export const PALETTE: PaletteItem[] = [
  {
    id: 'http',
    group: 'API',
    label: 'HTTP request',
    hint: 'Call a REST endpoint and check the response',
    icon: SendIcon,
    type: 'http',
    make: () => base('http', 'HTTP request', { ...EMPTY_HTTP }, [{ path: 'status', op: 'lt', expected: '400' }]),
  },
  ...BROWSER_ACTIONS.map((a): PaletteItem => ({
    id: `browser-${a.action}`,
    group: 'Browser',
    label: a.label,
    hint: a.hint,
    icon: a.icon,
    type: 'browser',
    make: () =>
      base(
        'browser',
        a.label,
        {
          action: a.action,
          url: a.action === 'navigate' || a.action === 'login' ? '{{baseUrl}}/' : undefined,
          selector: ['navigate', 'login', 'waitUrl', 'screenshot', 'evaluate'].includes(a.action) ? undefined : '',
        },
        a.action === 'read' ? [{ path: 'visible', op: 'eq', expected: 'true' }] : [],
      ),
  })),
  {
    id: 'sql',
    group: 'Data',
    label: 'SQL query',
    hint: 'Query a database through its MCP server',
    icon: DatabaseIcon,
    type: 'mcp',
    make: () => base('mcp', 'SQL query', { server: '', tool: 'query', args: '{\n  "sql": "SELECT 1"\n}' }, [{ path: 'isError', op: 'eq', expected: 'false' }]),
  },
  {
    id: 'mcp',
    group: 'Data',
    label: 'MCP tool',
    hint: 'Call any tool: Datadog logs, Azure, GitHub...',
    icon: PlugIcon,
    type: 'mcp',
    make: () => base('mcp', 'MCP tool', { server: '', tool: '', args: '{}' }),
  },
  {
    id: 'rabbit-publish',
    group: 'Messaging',
    label: 'Publish message',
    hint: 'Send a message to a RabbitMQ exchange',
    icon: SendIcon,
    type: 'rabbit-publish',
    make: () =>
      base('rabbit-publish', 'Publish message', {
        connectionId: '',
        vhost: '/',
        exchange: '',
        routingKey: '',
        payload: '{\n}',
        headers: '{}',
        contentType: 'application/json',
      }),
  },
  {
    id: 'rabbit-expect',
    group: 'Messaging',
    label: 'Expect message',
    hint: 'Wait for a matching message on a queue',
    icon: MailCheckIcon,
    type: 'rabbit-expect',
    make: () => ({ ...base('rabbit-expect', 'Expect message', { connectionId: '', vhost: '/', queue: '', where: [] }), timeoutSec: 60 }),
  },
  {
    id: 'command',
    group: 'Flow',
    label: 'Shell command',
    hint: 'Run a command (kubectl, az, scripts...)',
    icon: SquareTerminalIcon,
    type: 'command',
    make: () => base('command', 'Shell command', { command: '' }, [{ path: 'exitCode', op: 'eq', expected: '0' }]),
  },
  {
    id: 'wait',
    group: 'Flow',
    label: 'Wait',
    hint: 'Pause for a number of seconds',
    icon: ClockIcon,
    type: 'wait',
    make: () => base('wait', 'Wait', { seconds: 5 }),
  },
  {
    id: 'set',
    group: 'Flow',
    label: 'Set variables',
    hint: 'Compute values for later steps',
    icon: VariableIcon,
    type: 'set',
    make: () => base('set', 'Set variables', { vars: [{ key: '', value: '' }] }),
  },
  {
    id: 'manual',
    group: 'Flow',
    label: 'Manual check',
    hint: 'Pause until a person confirms something',
    icon: HandIcon,
    type: 'manual',
    make: () => base('manual', 'Manual check', { instructions: '' }),
  },
];

export function iconOf(step: Pick<Step, 'type' | 'config'>): LucideIcon {
  if (step.type === 'browser') {
    return BROWSER_ACTIONS.find((a) => a.action === (step.config as BrowserConfig).action)?.icon ?? GlobeIcon;
  }
  if (step.type === 'mcp' && (step.config as McpConfig).tool === 'query') {
    return DatabaseIcon;
  }

  return PALETTE.find((p) => p.type === step.type)?.icon ?? BracesIcon;
}

/** One line under the node title: what the step does. */
export function summaryOf(step: Step): string {
  const c = step.config;
  switch (step.type) {
    case 'http':
      return `${c.method} ${c.url}`;
    case 'browser': {
      const a = c as BrowserConfig;
      const label = BROWSER_ACTIONS.find((x) => x.action === a.action)?.label ?? a.action;
      const target =
        a.action === 'navigate' || a.action === 'waitUrl' || a.action === 'login'
          ? a.url
          : a.action === 'press'
            ? `${a.key ?? ''}${a.selector ? ` on ${a.selector}` : ''}`
            : a.selector;

      return `${label}${target ? `: ${target}` : ''}${a.action === 'fill' || a.action === 'select' ? ` = ${a.value ?? ''}` : ''}`;
    }
    case 'mcp':
      return c.server ? `${c.server} · ${c.tool || 'pick a tool'}` : 'Pick a server and a tool';
    case 'rabbit-publish':
      return `${c.exchange || '(default)'} → ${c.routingKey || '?'}`;
    case 'rabbit-expect':
      return `on ${c.queue || '?'}${c.where?.length ? ` where ${c.where.length} condition(s)` : ''}`;
    case 'command':
      return (c.command as string).split('\n')[0] || 'No command yet';
    case 'wait':
      return `${c.seconds} s`;
    case 'set':
      return (c.vars as KeyValue[])
        .filter((v) => v.key)
        .map((v) => v.key)
        .join(', ');
    case 'manual':
      return (c.instructions as string).split('\n')[0] || 'Describe what to check';
  }
}

/** Fields of a step's output, for the assertion and extraction path hints. */
export function outputFields(step: Pick<Step, 'type' | 'config'>): string[] {
  switch (step.type) {
    case 'http':
      return ['status', 'ok', 'body', 'body.<field>', 'headers.<name>', 'durationMs', 'url'];
    case 'browser': {
      const action = (step.config as BrowserConfig).action;

      return action === 'evaluate'
        ? ['result', 'url', 'title']
        : action === 'login'
          ? ['url', 'title', 'signedIn', 'reusedSignIn']
          : ['url', 'title', 'text', 'value', 'visible', 'count'];
    }
    case 'mcp':
      return ['isError', 'text', 'json', 'json.<field>', 'json.records[0].<column>', 'json.rowCount', 'durationMs'];
    case 'rabbit-publish':
      return ['routed'];
    case 'rabbit-expect':
      return ['message.body', 'message.body.<field>', 'message.headers.<name>', 'message.routingKey', 'scanned'];
    case 'command':
      return ['exitCode', 'stdout', 'stderr', 'json'];
    case 'set':
      return ['<variable>'];
    default:
      return [];
  }
}

export function makeStep(item: PaletteItem): Step {
  return { ...item.make(), id: newId() };
}

export function duration(ms?: number): string {
  if (ms === undefined) {
    return '';
  }
  if (ms < 1000) {
    return `${ms} ms`;
  }
  const s = ms / 1000;

  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export const artifactUrl = (runId: string, file: string): string => `/api/e2e/runs/${runId}/artifacts/${encodeURIComponent(file)}`;

/** Variable names a step can use: environment, test inputs, and what the earlier steps extract or set. */
export function variablesBefore(test: E2eTest, index: number, env?: E2eEnvironment): { name: string; source: string }[] {
  const out: { name: string; source: string }[] = [{ name: 'envName', source: 'built-in' }];
  env?.vars.forEach((v) => out.push({ name: v.key, source: v.secret ? `${env.name} (secret)` : env.name }));
  test.vars.forEach((v) => out.push({ name: v.key, source: 'test input' }));
  test.steps.slice(0, Math.max(0, index)).forEach((s, i) => {
    s.extract.filter((x) => x.name).forEach((x) => out.push({ name: x.name, source: `step ${i + 1}` }));
    if (s.type === 'set') {
      (s.config.vars as KeyValue[]).filter((v) => v.key).forEach((v) => out.push({ name: v.key, source: `step ${i + 1}` }));
    }
  });
  const seen = new Set<string>();

  return out
    .reverse()
    .filter((v) => (seen.has(v.name) ? false : (seen.add(v.name), true)))
    .reverse();
}
