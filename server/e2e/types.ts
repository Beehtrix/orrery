export type StepType = 'http' | 'browser' | 'mcp' | 'rabbit-publish' | 'rabbit-expect' | 'command' | 'wait' | 'set' | 'manual';

export const STEP_TYPES: StepType[] = ['http', 'browser', 'mcp', 'rabbit-publish', 'rabbit-expect', 'command', 'wait', 'set', 'manual'];

export type AssertionOp = 'eq' | 'neq' | 'contains' | 'not_contains' | 'matches' | 'exists' | 'not_exists' | 'gt' | 'gte' | 'lt' | 'lte';

export const ASSERTION_OPS: AssertionOp[] = ['eq', 'neq', 'contains', 'not_contains', 'matches', 'exists', 'not_exists', 'gt', 'gte', 'lt', 'lte'];

export interface Assertion {
  id: string;
  /** Path into the step output, e.g. `status`, `body.items[0].id`, `headers.content-type`, `text`. */
  path: string;
  op: AssertionOp;
  /** Template; ignored by exists / not_exists. */
  expected?: string;
  /** Description shown in the report instead of the generated one. */
  label?: string;
}

export interface Extraction {
  id: string;
  /** Variable name the value is stored under. */
  name: string;
  path: string;
  /** Optional regex applied to the value; the first capture group (or the whole match) is kept. */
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

export const BROWSER_ACTIONS: BrowserAction[] = [
  'navigate',
  'login',
  'click',
  'fill',
  'select',
  'check',
  'uncheck',
  'press',
  'hover',
  'wait',
  'waitUrl',
  'read',
  'screenshot',
  'evaluate',
];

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
  /** Sign-in: signed in once the URL matches (glob or /regex/)... */
  doneUrl?: string;
  /** ...or this element is visible. */
  doneSelector?: string;
  /** Sign-in: keep the cookies and storage for the next runs on the environment (default true). */
  keepSession?: boolean;
  /** Open page: pause for an interactive sign-in when the app redirects to a sign-in page (default auto). */
  signIn?: 'auto' | 'off';
}

export interface McpConfig {
  server: string;
  tool: string;
  /** JSON template of the tool arguments. */
  args: string;
}

export interface RabbitPublishConfig {
  connectionId: string;
  vhost: string;
  exchange: string;
  routingKey: string;
  payload: string;
  /** JSON template of the message headers. */
  headers: string;
  contentType: string;
}

export interface RabbitExpectConfig {
  connectionId: string;
  vhost: string;
  queue: string;
  /** Conditions a message must meet (evaluated on each message); empty matches the first new message. */
  where: Assertion[];
}

export interface CommandConfig {
  command: string;
  cwd?: string;
}

export interface WaitConfig {
  seconds: number;
}

export interface SetConfig {
  vars: KeyValue[];
}

export interface ManualConfig {
  instructions: string;
}

export type StepConfig =
  HttpConfig | BrowserConfig | McpConfig | RabbitPublishConfig | RabbitExpectConfig | CommandConfig | WaitConfig | SetConfig | ManualConfig;

export interface Step {
  id: string;
  type: StepType;
  title: string;
  notes?: string;
  disabled?: boolean;
  config: StepConfig;
  assertions: Assertion[];
  extract: Extraction[];
  /** Repeats the step until it passes (polling for eventually consistent systems). */
  retry?: { attempts: number; intervalSec: number };
  timeoutSec?: number;
  /** A failure is reported but the run goes on. */
  continueOnFail?: boolean;
  /** Runs even after an earlier failure (cleanup). */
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
  /** How the tracker writes it: AB#12, PROJ-12, #12. */
  key?: string;
  title?: string;
  url?: string;
}

export interface E2eTest {
  id: string;
  name: string;
  description: string;
  tags: string[];
  workItem?: WorkItemRef;
  /** The user story or bug of the task in `workItem`: its tests include this one. */
  story?: WorkItemRef;
  /** Inputs with default values; a run can override them. */
  vars: KeyValue[];
  steps: Step[];
  settings: TestSettings;
  createdAt: number;
  updatedAt: number;
}

export interface EnvVar {
  key: string;
  /** Empty for secrets (kept encrypted). */
  value: string;
  secret: boolean;
}

export interface E2eEnvironment {
  id: string;
  name: string;
  description: string;
  vars: EnvVar[];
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
  /** What was sent, resolved and with secrets masked. */
  input?: unknown;
  /** What came back, with secrets masked and large values clipped. */
  output?: unknown;
  assertions: AssertionResult[];
  extracted: Record<string, unknown>;
  artifacts: Artifact[];
  logs: string[];
  error?: string;
  /** Manual steps: the decision and who made it. */
  manual?: { instructions: string; passed?: boolean; note?: string; at?: number };
  /** Sign-in steps: waiting for the person in the live browser, or how the sign-in went. */
  signIn?: { url: string; waiting: boolean; reused?: boolean; saved?: boolean };
  /** Browser steps: the elements of the page after the step were kept (see the page endpoint). */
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
  /** The definition the run executed (later edits do not change the evidence). */
  test: E2eTest;
  steps: StepResult[];
  vars: Record<string, unknown>;
  createdAt: number;
  startedAt: number;
  endedAt?: number;
  error?: string;
  appVersion: string;
  postedToWorkItemAt?: number;
  /** Partial run that reused the variables of this earlier run. */
  seededFrom?: string;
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
  trigger: E2eRun['trigger'];
  workItem?: WorkItemRef;
  story?: WorkItemRef;
  createdAt: number;
  endedAt?: number;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}
