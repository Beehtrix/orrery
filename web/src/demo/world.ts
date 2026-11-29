/**
 * The fictitious team every demo fixture draws from, so a story in Work items is the same story in Flows,
 * Deployments and the sessions tree. All names are invented.
 */
import type { PersonRef } from '../types';

export const ORG = 'contoso';
export const PROJECT = 'Northwind';
export const TEAM = 'Payments Squad';
export const AREA_NAME = 'Payments';
export const AREA_PATH = 'Northwind\\Payments';
export const ADO_BASE = `https://dev.azure.com/${ORG}/${PROJECT}`;
export const GITHUB_ORG = 'contoso-dev';

export const ME: PersonRef = { name: 'Alex Rivera', email: 'alex.rivera@contoso.example' };
export const PEOPLE: PersonRef[] = [
  ME,
  { name: 'Priya Natarajan', email: 'priya.natarajan@contoso.example' },
  { name: 'Marcus Chen', email: 'marcus.chen@contoso.example' },
  { name: 'Sofia Lindqvist', email: 'sofia.lindqvist@contoso.example' },
  { name: 'Diego Morales', email: 'diego.morales@contoso.example' },
  { name: 'Hannah Okafor', email: 'hannah.okafor@contoso.example' },
];
export const PO: PersonRef = PEOPLE[3];
export const FA: PersonRef = PEOPLE[5];

export interface DemoRepo {
  name: string;
  url: string;
  /** Kubernetes component deployed from this repository. */
  component: string;
  service: string;
}

export const REPOS: DemoRepo[] = [
  { name: 'payments-api', url: `https://github.com/${GITHUB_ORG}/payments-api`, component: 'payments-api', service: 'payments-api' },
  { name: 'invoice-worker', url: `https://github.com/${GITHUB_ORG}/invoice-worker`, component: 'invoice-worker', service: 'invoice-worker' },
  { name: 'billing-bff', url: `https://github.com/${GITHUB_ORG}/billing-bff`, component: 'billing-bff', service: 'billing-bff' },
  { name: 'customer-portal', url: `https://github.com/${GITHUB_ORG}/customer-portal`, component: 'customer-portal', service: 'customer-portal' },
  { name: 'gitops-config', url: `https://github.com/${GITHUB_ORG}/gitops-config`, component: 'gitops-config', service: 'gitops-config' },
];

export const SERVICES = ['payments-api', 'invoice-worker', 'billing-bff', 'customer-portal'];

export const wiUrl = (id: number): string => `${ADO_BASE}/_workitems/edit/${id}`;
export const prUrl = (repo: string, n: number): string => `https://github.com/${GITHUB_ORG}/${repo}/pull/${n}`;

/** Releases a teammate started, offered by the Watch a release form in demo mode (even run: staging, odd PR: production). */
export const DEMO_RELEASE_LINKS = { run: `${ADO_BASE}/_build/results?buildId=30790`, pr: `${ADO_BASE}/_git/gitops-config/pullrequest/9327` };

export const SPRINT = {
  id: 'sprint-42',
  name: 'Sprint 42',
  path: `${PROJECT}\\Sprint 42`,
  start: (() => {
    const d = new Date();
    d.setDate(d.getDate() - 5);
    return d;
  })(),
};

/** Stories and tasks shared by Work items, Flows, Deployments and the sessions tree. */
export const STORIES = {
  refunds: { id: 48210, title: 'Partial refunds for card payments' },
  invoices: { id: 48236, title: 'Send invoice PDFs in the customer language' },
  retries: { id: 48251, title: 'Retry failed webhook deliveries with backoff' },
};

export const TASKS = {
  refundApi: { id: 48211, parent: STORIES.refunds.id, title: 'Add POST /refunds endpoint with partial amount validation', repo: 'payments-api' },
  refundUi: { id: 48212, parent: STORIES.refunds.id, title: 'Refund dialog in the customer portal', repo: 'customer-portal' },
  refundTest: { id: 48213, parent: STORIES.refunds.id, title: 'Technical test of partial refunds', repo: 'payments-api' },
  invoiceLang: { id: 48237, parent: STORIES.invoices.id, title: 'Pick the PDF template from the customer locale', repo: 'invoice-worker' },
  invoiceBff: { id: 48238, parent: STORIES.invoices.id, title: 'Expose the customer language in the billing BFF', repo: 'billing-bff' },
  retryPolicy: { id: 48252, parent: STORIES.retries.id, title: 'Exponential backoff policy for webhook retries', repo: 'payments-api' },
};

export const DATADOG_URL = 'https://datadog.contoso.example';
export const ddLogsUrl = (query: string): string => `${DATADOG_URL}/logs?query=${encodeURIComponent(query)}`;
export const SNYK_URL = 'https://snyk.contoso.example/org/contoso';

/** MCP server names used by chats, monitoring and runs. */
export const MCP_NAMES = {
  datadog: 'datadog',
  github: 'github',
  ado: 'azure-devops',
  confluence: 'confluence',
  snyk: 'snyk-reports',
  db: (env: string): string => `payments-db-${env}`,
};

/** Open Dependabot pull requests, shared by the Dependabot page and the monitoring security tab. */
export interface DemoDependabotPr {
  repo: string;
  number: number;
  package: string;
  from: string;
  to: string;
  ageDays: number;
  security: boolean;
  checks: 'passing' | 'failing' | 'pending';
  mergeable: 'clean' | 'conflicts' | 'blocked';
  review: 'approved' | 'required' | 'changes_requested';
  /** Sprint task the pull request title is already prefixed with. */
  taskId?: number;
  notes?: string;
}

export const DEPENDABOT_PRS: DemoDependabotPr[] = [
  {
    repo: 'payments-api',
    number: 412,
    package: 'Npgsql.EntityFrameworkCore.PostgreSQL',
    from: '9.0.2',
    to: '9.0.4',
    ageDays: 2,
    security: false,
    checks: 'passing',
    mergeable: 'clean',
    review: 'approved',
    taskId: 48290,
  },
  {
    repo: 'payments-api',
    number: 409,
    package: 'System.Text.Json',
    from: '8.0.4',
    to: '8.0.5',
    ageDays: 6,
    security: true,
    checks: 'passing',
    mergeable: 'clean',
    review: 'required',
    notes: 'Fixes GHSA-8g4q-xg66-9fp4 (denial of service on deeply nested JSON).',
  },
  {
    repo: 'payments-api',
    number: 401,
    package: 'MassTransit',
    from: '8.2.5',
    to: '8.3.1',
    ageDays: 11,
    security: false,
    checks: 'failing',
    mergeable: 'clean',
    review: 'required',
    taskId: 48271,
    notes: 'Integration tests fail: consumer definition API changed (ConfigureConsumer signature).',
  },
  {
    repo: 'invoice-worker',
    number: 188,
    package: 'QuestPDF',
    from: '2024.7.3',
    to: '2024.10.2',
    ageDays: 4,
    security: false,
    checks: 'passing',
    mergeable: 'conflicts',
    review: 'required',
    notes: 'Conflicts with the locale template change of AB#48237 in Directory.Packages.props.',
  },
  {
    repo: 'invoice-worker',
    number: 186,
    package: 'Azure.Storage.Blobs',
    from: '12.21.2',
    to: '12.22.1',
    ageDays: 8,
    security: false,
    checks: 'passing',
    mergeable: 'clean',
    review: 'approved',
    taskId: 48272,
  },
  {
    repo: 'billing-bff',
    number: 97,
    package: 'Microsoft.Identity.Web',
    from: '2.19.1',
    to: '3.2.0',
    ageDays: 15,
    security: false,
    checks: 'failing',
    mergeable: 'blocked',
    review: 'changes_requested',
    notes: 'Major upgrade: token cache options moved; reviewer asked for a migration note.',
  },
  {
    repo: 'billing-bff',
    number: 99,
    package: 'Refit',
    from: '7.1.2',
    to: '7.2.1',
    ageDays: 1,
    security: false,
    checks: 'pending',
    mergeable: 'clean',
    review: 'required',
  },
  {
    repo: 'customer-portal',
    number: 233,
    package: 'vite',
    from: '5.4.2',
    to: '5.4.11',
    ageDays: 3,
    security: true,
    checks: 'passing',
    mergeable: 'clean',
    review: 'approved',
    notes: 'Fixes CVE-2024-45811 (dev server file read bypass).',
  },
  {
    repo: 'customer-portal',
    number: 230,
    package: 'react-router-dom',
    from: '6.26.1',
    to: '7.0.1',
    ageDays: 9,
    security: false,
    checks: 'failing',
    mergeable: 'clean',
    review: 'required',
    notes: 'Breaking: loaders moved to react-router; 14 type errors in src/routes.',
  },
];
