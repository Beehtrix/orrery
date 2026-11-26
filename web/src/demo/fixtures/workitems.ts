/**
 * Work items of the Payments Squad: the sprint, the backlog and the agent runs started from them
 * (implement, subtask, technical test), all sharing the stories and tasks of world.ts.
 */
import type { ChatMessage, Iteration, ReleaseStatus, RunMeta, RunSnapshot, TaskActions, TestEnvironment, WorkItem, WorkItemSnapshot, WorkItemState } from '../../types';
import { DemoHttpError, route } from '../router';
import { seedRun, startRun, type Step } from '../runs';
import { AREA_NAME, GITHUB_ORG, ME, PEOPLE, PROJECT, REPOS, SPRINT, STORIES, TASKS, TEAM, prUrl, wiUrl } from '../world';
import { DAY, emit, HOUR, MINUTE, newId, notify } from '../util';

// ---------- iterations ----------

const SPRINT_DAYS = 14;
const day = (offset: number): string => {
  const d = new Date(SPRINT.start);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString();
};

const ITERATIONS: Iteration[] = [
  { id: 'sprint-40', name: 'Sprint 40', path: `${PROJECT}\\Sprint 40`, timeFrame: 'past', startDate: day(-2 * SPRINT_DAYS), finishDate: day(-SPRINT_DAYS - 3) },
  { id: 'sprint-41', name: 'Sprint 41', path: `${PROJECT}\\Sprint 41`, timeFrame: 'past', startDate: day(-SPRINT_DAYS), finishDate: day(-3) },
  { id: SPRINT.id, name: SPRINT.name, path: SPRINT.path, timeFrame: 'current', startDate: day(0), finishDate: day(SPRINT_DAYS - 3) },
  { id: 'sprint-43', name: 'Sprint 43', path: `${PROJECT}\\Sprint 43`, timeFrame: 'future', startDate: day(SPRINT_DAYS), finishDate: day(2 * SPRINT_DAYS - 3) },
  { id: 'sprint-44', name: 'Sprint 44', path: `${PROJECT}\\Sprint 44`, timeFrame: 'future', startDate: day(2 * SPRINT_DAYS), finishDate: day(3 * SPRINT_DAYS - 3) },
];
const BACKLOG_PATH = PROJECT;

// ---------- work items ----------

interface DemoItem extends WorkItem {
  /** Repository the task is coded in, for flows and implement runs. */
  repo?: string;
}

const [alex, priya, marcus, sofia, diego, hannah] = PEOPLE;
const who = (p: { name: string; email: string }): { name: string; email: string } => ({ name: p.name, email: p.email });

const store = new Map<number, DemoItem>();

function add(w: Omit<DemoItem, 'url' | 'source'> & { iteration?: string }): void {
  const { iteration, ...rest } = w;
  const it = ITERATIONS.find((i) => i.id === (iteration ?? SPRINT.id));
  store.set(w.id, { ...rest, url: wiUrl(w.id), source: 'sprint', iterationPath: iteration === 'backlog' ? BACKLOG_PATH : it?.path });
}

function task(id: number, parentId: number, title: string, state: string, est: number, assignee?: { name: string; email: string }, extra: Partial<DemoItem> & { iteration?: string } = {}): void {
  const closed = /^(closed|done)$/i.test(state);
  add({
    id,
    parentId,
    type: 'Task',
    title,
    state,
    originalEstimate: est,
    remainingWork: closed ? 0 : (extra.remainingWork ?? est),
    completedWork: closed ? (extra.completedWork ?? est) : extra.completedWork,
    assignedTo: assignee && who(assignee),
    ...extra,
  });
}

// Sprint 42 (current)
add({ id: STORIES.refunds.id, type: 'User Story', title: STORIES.refunds.title, state: 'Active', assignedTo: who(alex) });
task(TASKS.refundApi.id, STORIES.refunds.id, TASKS.refundApi.title, 'Closed', 6, alex, { repo: TASKS.refundApi.repo, completedWork: 5.5 });
task(TASKS.refundUi.id, STORIES.refunds.id, TASKS.refundUi.title, 'Active', 5, alex, { repo: TASKS.refundUi.repo, remainingWork: 3, completedWork: 2 });
task(TASKS.refundTest.id, STORIES.refunds.id, TASKS.refundTest.title, 'New', 3, hannah, { repo: TASKS.refundTest.repo });
task(48214, STORIES.refunds.id, 'Deploy to stg', 'New', 0.5, alex);
task(48215, STORIES.refunds.id, 'Tasking', 'Closed', 1, alex);

add({ id: STORIES.invoices.id, type: 'User Story', title: STORIES.invoices.title, state: 'Active', assignedTo: who(priya) });
task(TASKS.invoiceLang.id, STORIES.invoices.id, TASKS.invoiceLang.title, 'Closed', 8, priya, { repo: TASKS.invoiceLang.repo, completedWork: 9 });
task(TASKS.invoiceBff.id, STORIES.invoices.id, TASKS.invoiceBff.title, 'Closed', 4, marcus, { repo: TASKS.invoiceBff.repo, completedWork: 3.5 });
task(48239, STORIES.invoices.id, 'Technical test', 'Active', 3, hannah, { remainingWork: 1, completedWork: 2 });
task(48240, STORIES.invoices.id, 'Deploy to stg', 'New', 0.5, priya);
task(48241, STORIES.invoices.id, 'Tasking', 'Closed', 1, priya);

add({ id: STORIES.retries.id, type: 'User Story', title: STORIES.retries.title, state: 'Resolved', assignedTo: who(alex) });
task(TASKS.retryPolicy.id, STORIES.retries.id, TASKS.retryPolicy.title, 'Closed', 6, alex, { repo: TASKS.retryPolicy.repo, completedWork: 6.5 });
task(48253, STORIES.retries.id, 'Technical test', 'Closed', 2, hannah);
task(48254, STORIES.retries.id, 'Deploy to stg', 'Closed', 0.5, alex);
task(48255, STORIES.retries.id, 'FA test', 'Active', 2, hannah, { remainingWork: 2 });
task(48256, STORIES.retries.id, 'Deploy to prd', 'New', 0.5, alex);

export const CARDS = { id: 48270, title: 'Let customers pay with a saved card at checkout' };
add({ id: CARDS.id, type: 'User Story', title: CARDS.title, state: 'Approved', assignedTo: who(diego) });
task(48271, CARDS.id, 'Store card tokens from the payment vault on the customer', 'New', 6, undefined, { repo: 'payments-api' });
task(48272, CARDS.id, 'Expose the saved cards in the billing BFF', 'New', 3, undefined, { repo: 'billing-bff' });
task(48273, CARDS.id, 'Saved card picker on the checkout page', 'New', 5, undefined, { repo: 'customer-portal' });
task(48274, CARDS.id, 'Technical test', 'New', 2, hannah);
task(48275, CARDS.id, 'Deploy to stg', 'New', 0.5);

add({ id: 48290, type: 'Bug', title: 'Refund webhook sends the amount in cents twice', state: 'Active', assignedTo: who(marcus) });
task(48291, 48290, 'Convert the webhook amount once in the RefundIssued mapper', 'Code Review', 2, marcus, { repo: 'payments-api', remainingWork: 0.5, completedWork: 1.5 });
task(48292, 48290, 'Technical test', 'New', 1, hannah);

add({ id: 48295, type: 'Bug', title: 'Invoice PDF footer overlaps the totals on A4 paper', state: 'New' });

// Sprint 41 (past)
add({ id: 48180, type: 'User Story', title: 'Email a receipt after each card payment', state: 'Closed', assignedTo: who(priya), iteration: 'sprint-41' });
task(48181, 48180, 'Publish PaymentCaptured to the receipts queue', 'Closed', 4, priya, { iteration: 'sprint-41', repo: 'payments-api' });
task(48182, 48180, 'Receipt email template with the payment summary', 'Closed', 5, sofia, { iteration: 'sprint-41', repo: 'invoice-worker' });
task(48183, 48180, 'Technical test', 'Closed', 2, hannah, { iteration: 'sprint-41' });
task(48184, 48180, 'Deploy to prd', 'Closed', 0.5, priya, { iteration: 'sprint-41' });
add({ id: 48195, type: 'Bug', title: 'Duplicate invoice numbers under load', state: 'Closed', assignedTo: who(marcus), iteration: 'sprint-41' });
task(48196, 48195, 'Take invoice numbers from a database sequence', 'Closed', 3, marcus, { iteration: 'sprint-41', repo: 'invoice-worker' });
task(48197, 48195, 'Deploy to prd', 'Closed', 0.5, marcus, { iteration: 'sprint-41' });

// Sprint 40 (past)
add({ id: 48120, type: 'User Story', title: 'Show the payment history in the customer portal', state: 'Closed', assignedTo: who(diego), iteration: 'sprint-40' });
task(48121, 48120, 'Paged payment history endpoint', 'Closed', 4, alex, { iteration: 'sprint-40', repo: 'payments-api' });
task(48122, 48120, 'Payment history page', 'Closed', 6, diego, { iteration: 'sprint-40', repo: 'customer-portal' });

// Sprint 43 (next)
add({ id: 48300, type: 'User Story', title: 'Accept Apple Pay and Google Pay wallets', state: 'New', assignedTo: who(diego), iteration: 'sprint-43' });
add({ id: 48305, type: 'User Story', title: 'Dunning emails for failed subscription renewals', state: 'Approved', assignedTo: who(priya), iteration: 'sprint-43' });
task(48306, 48305, 'Schedule dunning reminders after a failed renewal', 'New', 5, undefined, { iteration: 'sprint-43', repo: 'invoice-worker' });
task(48307, 48305, 'Dunning email templates (3 reminders)', 'New', 3, undefined, { iteration: 'sprint-43', repo: 'invoice-worker' });

// Backlog
add({ id: 48320, type: 'User Story', title: 'Multi-currency settlement reports', state: 'New', iteration: 'backlog' });
add({ id: 48325, type: 'User Story', title: 'Export the PCI audit log as CSV', state: 'Approved', assignedTo: who(marcus), iteration: 'backlog' });
add({ id: 48330, type: 'Bug', title: 'Portal shows refund dates in UTC instead of local time', state: 'New', iteration: 'backlog' });
add({ id: 48335, type: 'Spike', title: 'Evaluate network tokens for recurring card payments', state: 'New', assignedTo: who(alex), iteration: 'backlog' });
add({ id: 48340, type: 'Feature', title: 'Self-service billing for small businesses', state: 'Active', assignedTo: who(sofia), iteration: 'backlog' });

let nextId = 48400;

// ---------- states and actions ----------

const ST = (name: string, category: string, color: string): WorkItemState => ({ name, category, color });
const STATES: Record<string, WorkItemState[]> = {
  task: [ST('New', 'Proposed', 'b2b2b2'), ST('Active', 'InProgress', '007acc'), ST('Code Review', 'InProgress', '8661c5'), ST('Closed', 'Completed', '339933'), ST('Removed', 'Removed', 'ffffff')],
  'user story': [ST('New', 'Proposed', 'b2b2b2'), ST('Approved', 'Proposed', '5688e0'), ST('Active', 'InProgress', '007acc'), ST('Resolved', 'Resolved', 'ff9d00'), ST('Closed', 'Completed', '339933'), ST('Removed', 'Removed', 'ffffff')],
  bug: [ST('New', 'Proposed', 'b2b2b2'), ST('Approved', 'Proposed', '5688e0'), ST('Active', 'InProgress', '007acc'), ST('Resolved', 'Resolved', 'ff9d00'), ST('Closed', 'Completed', '339933')],
  default: [ST('New', 'Proposed', 'b2b2b2'), ST('Active', 'InProgress', '007acc'), ST('Resolved', 'Resolved', 'ff9d00'), ST('Closed', 'Completed', '339933')],
};

const isOpen = (state: string): boolean => !/^(closed|done|removed|resolved|completed)$/i.test(state);
const FA_TEST = /^fa tests?( \(staging\))?$/i;
const TECH_TEST = /^(fa\/)?technical tests?\b/i;
const BOOKKEEPING = /^(tasking|non[- ]functional requirements|done|deploy (to )?dev)$/i;

export function deployEnvOf(title: string): 'stg' | 'prd' | undefined {
  if (!/^\s*deploy\b/i.test(title)) {
    return undefined;
  }
  const stg = /\b(stg|staging|stage)\b/i.test(title);
  const prd = /\b(prd|prod|production)\b/i.test(title);
  return stg === prd ? undefined : stg ? 'stg' : 'prd';
}

function taskActions(w: WorkItem): TaskActions | undefined {
  if (w.type.toLowerCase() !== 'task') {
    return undefined;
  }
  const none: TaskActions = { implement: false, test: [], deploy: [] };
  if (w.state.toLowerCase() === 'removed') {
    return none;
  }
  if (FA_TEST.test(w.title.trim())) {
    return { ...none, test: ['staging'] };
  }
  if (TECH_TEST.test(w.title.trim())) {
    return { ...none, test: ['dev'] };
  }
  const env = deployEnvOf(w.title);
  if (env) {
    return { ...none, deploy: [env] };
  }
  if (BOOKKEEPING.test(w.title.trim())) {
    return none;
  }
  return { implement: isOpen(w.state), test: ['local', 'dev', 'staging'], deploy: ['stg', 'prd'] };
}

function view(w: DemoItem, source: WorkItem['source'] = 'sprint'): WorkItem {
  const { repo: _repo, ...rest } = w;
  return { ...rest, source, actions: taskActions(w) };
}

// ---------- shared access for flows ----------

export const findItem = (id: number): DemoItem | undefined => store.get(id);
export const tasksOf = (parentId: number): DemoItem[] => [...store.values()].filter((w) => w.parentId === parentId && w.type === 'Task');
export const repoOf = (id: number): string => store.get(id)?.repo ?? 'payments-api';

export function updateItem(id: number, patch: Partial<DemoItem>): DemoItem | undefined {
  const w = store.get(id);
  if (!w) {
    return undefined;
  }
  Object.assign(w, patch);
  return w;
}

/** Moves a task to Active and assigns it to you, as the server does when an agent picks it up. */
export function pickUp(id: number): void {
  const w = store.get(id);
  if (w && /^new$/i.test(w.state)) {
    w.state = 'Active';
  }
  if (w && !w.assignedTo) {
    w.assignedTo = who(ME);
  }
  const parent = w?.parentId ? store.get(w.parentId) : undefined;
  if (parent && /^(new|approved)$/i.test(parent.state)) {
    parent.state = 'Active';
    parent.assignedTo ??= who(ME);
  }
}

export const parentIdOf = (id: number): number | undefined => store.get(id)?.parentId;

export function addTask(parentId: number, title: string, estimate: number, repo?: string): DemoItem {
  const parent = store.get(parentId);
  const w: DemoItem = {
    id: nextId++,
    parentId,
    type: 'Task',
    title,
    state: 'New',
    originalEstimate: estimate,
    remainingWork: estimate,
    url: wiUrl(nextId - 1),
    source: 'sprint',
    iterationPath: parent?.iterationPath ?? SPRINT.path,
    repo,
  };
  store.set(w.id, w);
  return w;
}

export function workItemMeta(w: WorkItem): Partial<RunMeta> {
  const p = w.parentId ? store.get(w.parentId) : undefined;
  return {
    workItemId: w.id,
    workItemTitle: w.title,
    workItemType: w.type,
    workItemUrl: w.url,
    workItemParent: p && { id: p.id, title: p.title, type: p.type, url: p.url },
  };
}

// ---------- release status ----------

const releases = new Map<number, ReleaseStatus>();
const rel = (repo: string, tag: string, stg: boolean, prd: boolean): ReleaseStatus['releases'][number] => ({ repo: `${GITHUB_ORG}/${repo}`, tag, stg, prd });
function setRelease(id: number, list: ReleaseStatus['releases'], merged = list.length, untagged = 0, blink?: string): void {
  releases.set(id, { checkedAt: Date.now() - 4 * MINUTE, merged, untagged, releases: list, stg: list.length > 0 && list.every((r) => r.stg), prd: list.length > 0 && list.every((r) => r.prd), blink });
}
setRelease(STORIES.refunds.id, [rel('payments-api', 'v2.15.0', false, false)]);
setRelease(STORIES.invoices.id, [rel('invoice-worker', 'v3.8.1', false, false), rel('billing-bff', 'v1.22.0', false, false)]);
setRelease(STORIES.retries.id, [rel('payments-api', 'v2.14.0', true, false)]);
setRelease(48290, [], 0);
setRelease(48180, [rel('payments-api', 'v2.12.0', true, true), rel('invoice-worker', 'v3.7.0', true, true)]);
setRelease(48195, [rel('invoice-worker', 'v3.7.2', true, true)]);
setRelease(48120, [rel('payments-api', 'v2.10.1', true, true), rel('customer-portal', 'v5.3.0', true, true)]);

const tagCounters: Record<string, [number, number, number]> = {
  'payments-api': [2, 15, 0],
  'invoice-worker': [3, 8, 1],
  'billing-bff': [1, 22, 0],
  'customer-portal': [5, 6, 2],
};

/** A merged pull request: CI tags a new master release of the repository for the story. */
export function recordMerge(storyId: number, repo: string): void {
  const c = (tagCounters[repo] ??= [1, 0, 0]);
  c[2]++;
  const tag = `v${c.join('.')}`;
  const cur = releases.get(storyId);
  const list = (cur?.releases ?? []).filter((r) => r.repo !== `${GITHUB_ORG}/${repo}`);
  setRelease(storyId, [...list, rel(repo, tag, false, false)], (cur?.merged ?? 0) + 1);
  emit('releases', { id: storyId });
}

export function recordDeploy(storyId: number, env: 'stg' | 'prd'): void {
  const cur = releases.get(storyId);
  if (!cur) {
    return;
  }
  setRelease(
    storyId,
    cur.releases.map((r) => ({ ...r, stg: true, prd: r.prd || env === 'prd' })),
    cur.merged,
    cur.untagged,
  );
  emit('releases', { id: storyId });
}

// ---------- browser screenshots ----------

type Tone = 'ok' | 'warn' | 'error' | 'info';
const TONE: Record<Tone, [string, string]> = { ok: ['#dcfce7', '#166534'], warn: ['#fef3c7', '#92400e'], error: ['#fee2e2', '#991b1b'], info: ['#dbeafe', '#1e40af'] };
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export interface PageSpec {
  url: string;
  app?: string;
  nav?: string;
  title: string;
  subtitle?: string;
  rows?: string[][];
  banner?: { text: string; tone: Tone };
  dialog?: { title: string; fields: [string, string][]; button: string; error?: string };
  cursor?: [number, number];
}

const NAV = ['Overview', 'Payments', 'Refunds', 'Invoices', 'Customers', 'Settings'];

/** A fake browser screenshot of a Contoso portal page, as an SVG. */
export function pageSvg(p: PageSpec): string {
  const W = 960;
  const H = 600;
  const o: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Helvetica, Arial, sans-serif">`];
  o.push(`<rect width="${W}" height="${H}" fill="#f8fafc"/>`, `<rect width="${W}" height="40" fill="#e2e8f0"/>`);
  ['#f87171', '#fbbf24', '#34d399'].forEach((c, i) => o.push(`<circle cx="${20 + i * 18}" cy="20" r="6" fill="${c}"/>`));
  o.push(`<rect x="84" y="8" width="${W - 104}" height="24" rx="12" fill="#ffffff"/>`, `<text x="100" y="25" font-size="12" fill="#475569">${esc(p.url)}</text>`);
  o.push(`<rect y="40" width="${W}" height="48" fill="#1e3a8a"/>`, `<text x="24" y="70" font-size="17" font-weight="600" fill="#ffffff">${esc(p.app ?? 'Contoso Pay')}</text>`);
  o.push(`<circle cx="${W - 34}" cy="64" r="15" fill="#3b82f6"/>`, `<text x="${W - 34}" y="69" font-size="12" fill="#ffffff" text-anchor="middle">AR</text>`);
  o.push(`<rect y="88" width="180" height="${H - 88}" fill="#ffffff"/>`, `<line x1="180" y1="88" x2="180" y2="${H}" stroke="#e2e8f0"/>`);
  NAV.forEach((n, i) => {
    const y = 104 + i * 36;
    if (n === p.nav) {
      o.push(`<rect x="10" y="${y}" width="160" height="28" rx="6" fill="#dbeafe"/>`);
    }
    o.push(`<text x="24" y="${y + 19}" font-size="13" fill="${n === p.nav ? '#1e40af' : '#334155'}">${n}</text>`);
  });
  o.push(`<text x="204" y="126" font-size="21" font-weight="600" fill="#0f172a">${esc(p.title)}</text>`);
  if (p.subtitle) {
    o.push(`<text x="204" y="148" font-size="12" fill="#64748b">${esc(p.subtitle)}</text>`);
  }
  let y = 164;
  if (p.banner) {
    const [bg, fg] = TONE[p.banner.tone];
    o.push(`<rect x="204" y="${y}" width="${W - 228}" height="36" rx="6" fill="${bg}"/>`, `<text x="218" y="${y + 23}" font-size="13" fill="${fg}">${esc(p.banner.text)}</text>`);
    y += 50;
  }
  if (p.rows?.length) {
    const cols = p.rows[0].length;
    const cw = (W - 228) / cols;
    o.push(`<rect x="204" y="${y}" width="${W - 228}" height="${p.rows.length * 34}" rx="6" fill="#ffffff" stroke="#e2e8f0"/>`);
    p.rows.forEach((r, i) => {
      const ry = y + i * 34;
      if (i === 0) {
        o.push(`<rect x="205" y="${ry + 1}" width="${W - 230}" height="33" fill="#f1f5f9"/>`);
      } else {
        o.push(`<line x1="204" y1="${ry}" x2="${W - 24}" y2="${ry}" stroke="#e2e8f0"/>`);
      }
      r.forEach((c, j) => o.push(`<text x="${216 + j * cw}" y="${ry + 22}" font-size="12.5" ${i === 0 ? 'font-weight="600" fill="#475569"' : 'fill="#0f172a"'}>${esc(c)}</text>`));
    });
  }
  if (p.dialog) {
    const d = p.dialog;
    const dh = 110 + d.fields.length * 52 + (d.error ? 30 : 0);
    const dx = (W - 420) / 2;
    const dy = (H - dh) / 2 + 20;
    o.push(`<rect width="${W}" height="${H}" fill="#0f172a" fill-opacity="0.45"/>`, `<rect x="${dx}" y="${dy}" width="420" height="${dh}" rx="10" fill="#ffffff"/>`);
    o.push(`<text x="${dx + 20}" y="${dy + 34}" font-size="16" font-weight="600" fill="#0f172a">${esc(d.title)}</text>`);
    d.fields.forEach(([label, value], i) => {
      const fy = dy + 52 + i * 52;
      o.push(`<text x="${dx + 20}" y="${fy + 10}" font-size="11.5" fill="#64748b">${esc(label)}</text>`);
      o.push(`<rect x="${dx + 20}" y="${fy + 16}" width="380" height="28" rx="5" fill="#ffffff" stroke="#cbd5e1"/>`, `<text x="${dx + 30}" y="${fy + 35}" font-size="13" fill="#0f172a">${esc(value)}</text>`);
    });
    if (d.error) {
      o.push(`<text x="${dx + 20}" y="${dy + dh - 56}" font-size="12" fill="#b91c1c">${esc(d.error)}</text>`);
    }
    o.push(`<rect x="${dx + 280}" y="${dy + dh - 46}" width="120" height="32" rx="6" fill="#2563eb"/>`, `<text x="${dx + 340}" y="${dy + dh - 25}" font-size="13" fill="#ffffff" text-anchor="middle">${esc(d.button)}</text>`);
  }
  if (p.cursor) {
    const [cx, cy] = p.cursor;
    o.push(`<path d="M${cx} ${cy} l0 18 l5 -5 l4 9 l3 -1.5 l-4 -9 l7 0 z" fill="#0f172a" stroke="#ffffff" stroke-width="1"/>`);
  }
  o.push('</svg>');
  return o.join('');
}

// ---------- scenarios: what each story's code and tests look like ----------

interface Scenario {
  files: string[];
  testFile: string;
  plan: string;
  review: { finding: string; fix: string };
  api: { method: string; path: string; body?: string; status: string; response: string };
  pages: (base: string) => { action: string; detail?: string; page: PageSpec }[];
  logs: { service: string; query: string; lines: string[] };
  sql: { query: string; result: string };
  cases: [string, string][];
}

const SCENARIOS: Record<number, Scenario> = {
  [STORIES.refunds.id]: {
    files: ['src/Payments.Api/Refunds/RefundsController.cs', 'src/Payments.Api/Refunds/RefundRequestValidator.cs', 'src/Payments.Domain/Refunds/RefundUseCases.cs', 'src/Payments.Infrastructure/Psp/PspRefundClient.cs'],
    testFile: 'tests/Payments.Api.Tests/Refunds/GivenRefundUseCases.cs',
    plan: '1. Add `POST /v1/payments/{id}/refunds` taking an `amount` (minor units) and a `reason`.\n2. Validate the amount: positive, and not above the captured amount minus earlier refunds.\n3. Call the PSP refund API and store the `Refund` with its PSP reference.\n4. Publish `RefundIssued` so the invoice worker issues the credit note.',
    review: { finding: '**Major** `RefundUseCases.Issue` reads the refunded total and writes the new refund in two round trips: two concurrent refunds can both pass the check.', fix: 'Lock the payment row (`SELECT ... FOR UPDATE`) inside the transaction before summing the earlier refunds.' },
    api: { method: 'POST', path: '/v1/payments/pay_8f2k1q/refunds', body: '{ "amount": 2500, "reason": "Damaged item" }', status: '201 Created', response: '{ "id": "ref_31ad9", "paymentId": "pay_8f2k1q", "amount": 2500, "currency": "CAD", "status": "succeeded", "remaining": 7499 }' },
    pages: (base) => [
      { action: 'Open the payment', detail: `${base}/payments/pay_8f2k1q`, page: { url: `${base}/payments/pay_8f2k1q`, nav: 'Payments', title: 'Payment pay_8f2k1q', subtitle: 'Northwind Traders · captured 99.99 CAD', rows: [['Date', 'Type', 'Amount', 'Status'], ['Today 09:12', 'Capture', '99.99 CAD', 'Succeeded']], cursor: [820, 132] } },
      { action: 'Fill the refund dialog', detail: 'Amount 25.00, reason "Damaged item"', page: { url: `${base}/payments/pay_8f2k1q`, nav: 'Payments', title: 'Payment pay_8f2k1q', dialog: { title: 'Refund part of this payment', fields: [['Amount (max 99.99 CAD)', '25.00'], ['Reason', 'Damaged item']], button: 'Refund' }, cursor: [660, 420] } },
      { action: 'Check the refund', detail: 'Refund listed, 74.99 CAD left to refund', page: { url: `${base}/payments/pay_8f2k1q`, nav: 'Payments', title: 'Payment pay_8f2k1q', banner: { text: 'Refund of 25.00 CAD issued. 74.99 CAD can still be refunded.', tone: 'ok' }, rows: [['Date', 'Type', 'Amount', 'Status'], ['Today 09:12', 'Capture', '99.99 CAD', 'Succeeded'], ['Just now', 'Refund', '-25.00 CAD', 'Succeeded']] } },
      { action: 'Try to refund too much', detail: 'Amount 80.00 is rejected', page: { url: `${base}/payments/pay_8f2k1q`, nav: 'Payments', title: 'Payment pay_8f2k1q', dialog: { title: 'Refund part of this payment', fields: [['Amount (max 74.99 CAD)', '80.00'], ['Reason', 'Goodwill']], button: 'Refund', error: 'The amount is above what is left to refund (74.99 CAD).' } } },
    ],
    logs: { service: 'payments-api', query: 'service:payments-api @paymentId:pay_8f2k1q', lines: ['INFO  RefundsController POST /v1/payments/pay_8f2k1q/refunds amount=2500', 'INFO  PspRefundClient refund accepted pspRef=re_9QX2 latency=412ms', 'INFO  RefundUseCases RefundIssued published refundId=ref_31ad9', 'WARN  RefundRequestValidator rejected amount=8000 remaining=7499'] },
    sql: { query: "SELECT id, amount, status FROM refunds WHERE payment_id = 'pay_8f2k1q';", result: ' id        | amount | status\n-----------+--------+-----------\n ref_31ad9 |   2500 | succeeded\n(1 row)' },
    cases: [['TC1', 'Partial refund of 25.00 on a 99.99 payment'], ['TC2', 'Refund above the remaining amount is rejected'], ['TC3', 'RefundIssued is published once'], ['TC4', 'Refund dialog in the portal']],
  },
  [STORIES.invoices.id]: {
    files: ['src/Invoice.Worker/Pdf/InvoicePdfRenderer.cs', 'src/Invoice.Worker/Pdf/TemplateSelector.cs', 'src/Invoice.Worker/Templates/invoice.fr-CA.liquid', 'src/Invoice.Worker/Customers/CustomerLocaleQuerier.cs'],
    testFile: 'tests/Invoice.Worker.Tests/Pdf/GivenTemplateSelector.cs',
    plan: '1. Read the customer locale from the billing BFF.\n2. Pick `invoice.{locale}.liquid`, falling back to the language only (`fr`) and then to `en`.\n3. Format dates and amounts with the locale culture.',
    review: { finding: '**Minor** `TemplateSelector` builds the culture with `new CultureInfo(locale)` on every invoice; an unknown locale throws `CultureNotFoundException`.', fix: 'Use `CultureInfo.GetCultureInfo` in a try block and fall back to `en-CA`.' },
    api: { method: 'POST', path: '/v1/invoices/inv_20931/render', status: '200 OK', response: '{ "invoiceId": "inv_20931", "template": "invoice.fr-CA", "pages": 2, "url": "https://files.dev.contoso.example/invoices/inv_20931.pdf" }' },
    pages: (base) => [
      { action: 'Open the invoices of a French customer', detail: `${base}/customers/cus_fr_2291/invoices`, page: { url: `${base}/customers/cus_fr_2291/invoices`, nav: 'Invoices', title: 'Factures · Fromagerie Tremblay', subtitle: 'Langue du client : fr-CA', rows: [['Numéro', 'Date', 'Montant', 'État'], ['INV-20931', "Aujourd'hui", '1 249,00 $', 'Émise'], ['INV-20874', 'il y a 31 jours', '1 249,00 $', 'Payée']] } },
      { action: 'Open the PDF', detail: 'Template invoice.fr-CA', page: { url: 'https://files.dev.contoso.example/invoices/inv_20931.pdf', nav: 'Invoices', title: 'Facture INV-20931', banner: { text: 'Modèle : invoice.fr-CA · montants au format 1 249,00 $', tone: 'info' }, rows: [['Description', 'Qté', 'Prix', 'Total'], ['Forfait Paiements Pro', '1', '1 249,00 $', '1 249,00 $']] } },
    ],
    logs: { service: 'invoice-worker', query: 'service:invoice-worker @invoiceId:inv_20931', lines: ['INFO  TemplateSelector locale=fr-CA template=invoice.fr-CA', 'INFO  InvoicePdfRenderer rendered inv_20931 pages=2 in 380ms'] },
    sql: { query: "SELECT id, template, locale FROM invoice_documents WHERE invoice_id = 'inv_20931';", result: ' id      | template      | locale\n---------+---------------+--------\n doc_771 | invoice.fr-CA | fr-CA\n(1 row)' },
    cases: [['TC1', 'French customer gets the fr-CA template'], ['TC2', 'Unknown locale falls back to English'], ['TC3', 'Amounts formatted with the locale']],
  },
  [STORIES.retries.id]: {
    files: ['src/Payments.Api/Webhooks/WebhookDispatcher.cs', 'src/Payments.Api/Webhooks/RetryPolicy.cs', 'src/Payments.Infrastructure/Webhooks/WebhookDeliveryRepository.cs'],
    testFile: 'tests/Payments.Api.Tests/Webhooks/GivenRetryPolicy.cs',
    plan: '1. Retry failed deliveries after 1, 2, 4, 8 and 16 minutes, with 20% jitter.\n2. Stop after 6 attempts and mark the delivery `abandoned`.\n3. Store every attempt with its status code.',
    review: { finding: '**Major** The jitter uses `new Random()` per call: under load several deliveries get the same delay.', fix: 'Use `Random.Shared`.' },
    api: { method: 'POST', path: '/v1/webhooks/test-endpoint/fail?times=3', status: '202 Accepted', response: '{ "deliveryId": "wh_d_5120", "attempts": 1, "nextAttemptAt": "in 1 min" }' },
    pages: (base) => [
      { action: 'Open the webhook deliveries', detail: `${base}/settings/webhooks`, page: { url: `${base}/settings/webhooks`, nav: 'Settings', title: 'Webhook deliveries', rows: [['Delivery', 'Event', 'Attempts', 'Status'], ['wh_d_5120', 'payment.captured', '4', 'Delivered'], ['wh_d_5118', 'refund.issued', '6', 'Abandoned']] } },
    ],
    logs: { service: 'payments-api', query: 'service:payments-api @deliveryId:wh_d_5120', lines: ['WARN  WebhookDispatcher attempt=1 status=503 next=00:01:04', 'WARN  WebhookDispatcher attempt=2 status=503 next=00:02:11', 'WARN  WebhookDispatcher attempt=3 status=503 next=00:03:52', 'INFO  WebhookDispatcher attempt=4 status=200 delivered'] },
    sql: { query: "SELECT attempt, status_code FROM webhook_attempts WHERE delivery_id = 'wh_d_5120' ORDER BY attempt;", result: ' attempt | status_code\n---------+-------------\n       1 |         503\n       2 |         503\n       3 |         503\n       4 |         200\n(4 rows)' },
    cases: [['TC1', 'Failed delivery retried with backoff'], ['TC2', 'Delivery abandoned after 6 attempts'], ['TC3', 'Attempts stored with their status']],
  },
  [CARDS.id]: {
    files: ['src/Payments.Api/Customers/SavedCardsController.cs', 'src/Payments.Domain/Cards/SavedCard.cs', 'src/Payments.Infrastructure/Vault/VaultTokenClient.cs'],
    testFile: 'tests/Payments.Api.Tests/Cards/GivenSavedCards.cs',
    plan: '1. Store the vault token, brand, last 4 digits and expiry of a card on the customer (never the card number).\n2. `GET /v1/customers/{id}/cards` lists the saved cards, expired ones last.\n3. Pay with `cardId` instead of card details.',
    review: { finding: '**Major** `SavedCardsController.List` returns the vault token in the response.', fix: 'Map to `SavedCardDto` without the token.' },
    api: { method: 'GET', path: '/v1/customers/cus_4410/cards', status: '200 OK', response: '{ "items": [ { "id": "card_77", "brand": "visa", "last4": "4242", "expiry": "08/28" } ] }' },
    pages: (base) => [
      { action: 'Open the checkout', detail: `${base}/checkout/ord_9912`, page: { url: `${base}/checkout/ord_9912`, nav: 'Payments', title: 'Checkout · order ord_9912', subtitle: 'Total 149.00 CAD', rows: [['', 'Card', 'Expires', ''], ['(•)', 'Visa •••• 4242', '08/28', 'Default'], ['( )', 'Mastercard •••• 5100', '02/27', '']], cursor: [240, 228] } },
      { action: 'Pay with the saved card', detail: 'Visa •••• 4242', page: { url: `${base}/checkout/ord_9912/done`, nav: 'Payments', title: 'Thank you!', banner: { text: 'Paid 149.00 CAD with Visa •••• 4242.', tone: 'ok' } } },
    ],
    logs: { service: 'payments-api', query: 'service:payments-api @customerId:cus_4410', lines: ['INFO  SavedCardsController listed 2 cards for cus_4410', 'INFO  PaymentsController captured ord_9912 with card_77'] },
    sql: { query: "SELECT id, brand, last4 FROM saved_cards WHERE customer_id = 'cus_4410';", result: ' id      | brand      | last4\n---------+------------+-------\n card_77 | visa       | 4242\n card_78 | mastercard | 5100\n(2 rows)' },
    cases: [['TC1', 'Saved cards listed without the token'], ['TC2', 'Pay with a saved card'], ['TC3', 'Expired cards listed last']],
  },
  48290: {
    files: ['src/Payments.Api/Webhooks/Mappers/RefundIssuedMapper.cs', 'src/Payments.Api/Webhooks/Payloads/RefundPayload.cs'],
    testFile: 'tests/Payments.Api.Tests/Webhooks/GivenRefundIssuedMapper.cs',
    plan: '1. The amount is already in minor units in `RefundIssued`: remove the second `* 100` in the mapper.\n2. Add a test with 25.00 CAD expecting `2500`.',
    review: { finding: '**Minor** The test only covers CAD; JPY has no minor unit.', fix: 'Add a JPY case expecting the same amount.' },
    api: { method: 'POST', path: '/v1/payments/pay_77ab/refunds', body: '{ "amount": 2500 }', status: '201 Created', response: '{ "id": "ref_52c1", "amount": 2500, "status": "succeeded" }' },
    pages: (base) => [{ action: 'Open the webhook log', detail: `${base}/settings/webhooks`, page: { url: `${base}/settings/webhooks`, nav: 'Settings', title: 'Webhook deliveries', rows: [['Delivery', 'Event', 'Amount', 'Status'], ['wh_d_5301', 'refund.issued', '2500', 'Delivered']] } }],
    logs: { service: 'payments-api', query: 'service:payments-api @refundId:ref_52c1', lines: ['INFO  RefundIssuedMapper amount=2500 currency=CAD', 'INFO  WebhookDispatcher delivered refund.issued status=200'] },
    sql: { query: "SELECT payload->>'amount' AS amount FROM webhook_deliveries WHERE id = 'wh_d_5301';", result: ' amount\n--------\n 2500\n(1 row)' },
    cases: [['TC1', 'Webhook amount equals the refund amount'], ['TC2', 'JPY refund amount unchanged']],
  },
};

const storyOf = (w: WorkItem): number => (w.type === 'Task' && w.parentId ? w.parentId : w.id);
const scenarioFor = (w: WorkItem): Scenario => SCENARIOS[storyOf(w)] ?? SCENARIOS[STORIES.refunds.id];

const STACK: Record<string, 'dotnet' | 'node'> = { 'customer-portal': 'node' };
const NODE_FILES = ['src/features/payments/RefundDialog.tsx', 'src/features/payments/PaymentPage.tsx', 'src/api/payments.ts'];

const prCounters: Record<string, number> = { 'payments-api': 318, 'invoice-worker': 205, 'billing-bff': 142, 'customer-portal': 486, 'gitops-config': 1290 };
export const nextPr = (repo: string): string => prUrl(repo, (prCounters[repo] = (prCounters[repo] ?? 100) + 1));

// ---------- run scripts ----------

export interface ScriptOptions {
  /** Multiplies the tool durations: flows run faster than a single run. */
  k?: number;
  onPr?: (url: string) => void;
}

const branchFor = (w: WorkItem): string => `AB#${w.id}`;

export function implementScript(w: DemoItem, repo: string, opts: ScriptOptions = {}): Step[] {
  const k = opts.k ?? 1;
  const ms = (n: number): number => Math.round(n * k);
  const s = scenarioFor(w);
  const node = STACK[repo] === 'node';
  const files = node ? NODE_FILES : s.files;
  const testFile = node ? 'src/features/payments/RefundDialog.test.tsx' : s.testFile;
  const dir = `/workspace/_orrery/${repo}-AB${w.id}`;
  const pr = nextPr(repo);
  const testCmd = node ? 'npm test -- --run' : 'dotnet test --nologo';
  const testOut = node
    ? ' ✓ src/features/payments/RefundDialog.test.tsx (9 tests) 412ms\n ✓ src/api/payments.test.ts (6 tests) 88ms\n\n Test Files  14 passed (14)\n      Tests  121 passed (121)\n   Duration  6.21s'
    : '  Determining projects to restore...\n  All projects are up-to-date for restore.\n  Payments.Domain -> bin/Debug/net9.0/Payments.Domain.dll\n  Payments.Api -> bin/Debug/net9.0/Payments.Api.dll\nTest run for Payments.Api.Tests.dll (.NETCoreApp,Version=v9.0)\nStarting test execution, please wait...\n\nPassed!  - Failed:     0, Passed:   184, Skipped:     0, Total:   184, Duration: 7 s';
  return [
    { system: `Preparing ${repo} for branch ${branchFor(w)}...` },
    { run: () => pickUp(w.id) },
    { tool: 'git worktree add', category: 'shell', detail: `git fetch origin && git worktree add ${dir} -b ${branchFor(w)} origin/main`, output: `Preparing worktree (new branch '${branchFor(w)}')\nHEAD is now at 4e1c2a9 Merge pull request #${(prCounters[repo] ?? 100) - 1}`, ms: ms(1600) },
    { system: `Checkout ready: ${dir} (base main). AB#${w.id} set to Active and assigned to ${ME.name}.` },
    { status: 'coding' },
    { progress: 'Reading the work item', done: 0, total: 5 },
    { tool: 'wit_get_work_item', category: 'mcp', detail: `ado · AB#${w.id}${w.parentId ? ` and parent AB#${w.parentId}` : ''}`, output: `${w.type} ${w.id}: ${w.title}\nState: Active · Assigned to: ${ME.name}\nAcceptance criteria: 4 items`, ms: ms(900) },
    { think: `The story asks for "${findItem(storyOf(w))?.title ?? w.title}". Before changing anything I want to see how the existing code in ${repo} is layered and where the tests live.` },
    { progress: 'Reading the code', done: 1, total: 5 },
    { tool: 'grep', category: 'search', detail: node ? 'rg "refund" src --type ts' : 'rg "class .*Refund" src --type cs', output: files.map((f) => `${f}:12`).join('\n'), ms: ms(600) },
    ...files.slice(0, 3).map((f): Step => ({ tool: 'view', category: 'read', detail: f, output: `${f} (${120 + f.length * 3} lines)`, ms: ms(500) })),
    { say: `**Plan for AB#${w.id}**\n\n${s.plan}` },
    { progress: 'Writing the code', done: 2, total: 5 },
    ...files.map((f, i): Step => ({ tool: i === files.length - 1 && !node ? 'create' : 'edit', category: 'edit', detail: f, output: `+${18 + i * 11} −${i * 3}`, ms: ms(800) })),
    { tool: 'create', category: 'edit', detail: testFile, output: node ? '+96 (9 tests)' : '+142 (11 tests: When_Amount_Exceeds_Remaining_Then_Rejected, ...)', ms: ms(900) },
    { progress: 'Running the tests', done: 3, total: 5 },
    { console: `$ cd ${dir}\n$ ${testCmd}` },
    { tool: testCmd, category: 'shell', detail: dir, output: testOut.split('\n').slice(-1)[0], ms: ms(2600) },
    { console: testOut },
    { status: 'reviewing' },
    { progress: 'Code review', done: 4, total: 5 },
    { tool: 'code-review', category: 'agent', detail: `Reviewing the diff of ${branchFor(w)} against main`, output: '2 findings (1 to fix)', ms: ms(2400) },
    { say: `### Code review\n\n${files.length + 1} files changed. Two findings:\n\n1. ${s.review.finding}\n   *Fix:* ${s.review.fix}\n2. **Nit** a log line repeats the payment id already in the scope; left as is.` },
    { status: 'fixing' },
    { tool: 'edit', category: 'edit', detail: files[files.length > 2 ? 2 : 0], output: '+6 −3', ms: ms(900) },
    { console: `$ ${testCmd}\n${testOut.split('\n').slice(-1)[0]}` },
    { tool: testCmd, category: 'shell', detail: dir, output: 'All tests passed', ms: ms(1800) },
    { status: 'publishing' },
    { progress: 'Opening the pull request', done: 5, total: 5 },
    { tool: 'git push', category: 'shell', detail: `git commit -m "AB#${w.id} feat: ${w.title}" && git push -u origin ${branchFor(w)}`, output: `To github.com:${GITHUB_ORG}/${repo}.git\n * [new branch]      ${branchFor(w)} -> ${branchFor(w)}`, ms: ms(1200) },
    { tool: 'create_pull_request', category: 'mcp', detail: `github · ${repo}: AB#${w.id} ${w.title}`, output: pr, ms: ms(1000) },
    { meta: { prUrl: pr } },
    {
      run: () => {
        updateItem(w.id, { state: 'Code Review' });
        opts.onPr?.(pr);
      },
    },
    { say: `Pull request ready for review: [${repo}#${pr.split('/').pop()}](${pr})\n\n- ${files.length + 1} files, tests green (${node ? '121' : '184'} passed)\n- The review finding is fixed in a second commit\n- AB#${w.id} moved to **Code Review**` },
  ];
}

const HOSTS: Record<TestEnvironment, { portal: string; api: string; label: string }> = {
  dev: { portal: 'https://portal.dev.contoso.example', api: 'https://payments-api.dev.contoso.example', label: 'DEV' },
  staging: { portal: 'https://portal.stg.contoso.example', api: 'https://payments-api.stg.contoso.example', label: 'staging' },
  local: { portal: 'http://localhost:5173', api: 'http://localhost:5080', label: 'your feature branch' },
};

const confluenceUrl = (w: WorkItem, env: TestEnvironment): string =>
  `https://contoso.atlassian.example/wiki/spaces/PAY/pages/${(7_340_000 + w.id).toString()}/${env === 'staging' ? 'FA+test' : 'Technical+test'}+AB${w.id}`;

export function testScript(w: DemoItem, env: TestEnvironment, opts: ScriptOptions & { outcome?: 'passed' | 'failed'; repo?: string } = {}): Step[] {
  const k = opts.k ?? 1;
  const ms = (n: number): number => Math.round(n * k);
  const s = scenarioFor(w);
  const h = HOSTS[env];
  const story = findItem(storyOf(w));
  const page = confluenceUrl(story ?? w, env);
  const outcome = opts.outcome ?? 'passed';
  const pages = s.pages(h.portal);
  const total = s.cases.length;
  const steps: Step[] = [];
  if (env === 'local') {
    const repo = opts.repo ?? repoOf(w.id);
    steps.push(
      { system: `Checking out ${branchFor(w)} of ${repo} for a local test...` },
      { tool: 'git checkout', category: 'shell', detail: `git fetch && git checkout ${branchFor(w)}`, output: `Switched to branch '${branchFor(w)}'`, ms: ms(900) },
      { console: STACK[repo] === 'node' ? '$ npm ci && npm run dev\n  VITE v6.2.0  ready in 812 ms\n  ➜  Local:   http://localhost:5173/' : '$ docker compose up -d postgres rabbitmq\n$ dotnet run --project src/Payments.Api\ninfo: Microsoft.Hosting.Lifetime[14]\n      Now listening on: http://localhost:5080' },
      { tool: STACK[repo] === 'node' ? 'npm run dev' : 'dotnet run', category: 'shell', detail: repo, output: `Listening on ${STACK[repo] === 'node' ? h.portal : h.api}`, ms: ms(2200) },
    );
  } else {
    steps.push(
      { tool: 'getConfluencePage', category: 'mcp', detail: `confluence · User story AB#${story?.id ?? w.id}`, output: `${story?.title ?? w.title}\nAcceptance criteria (4), test data, links`, ms: ms(900) },
      { tool: 'wit_get_work_item', category: 'mcp', detail: `ado · AB#${w.id} and its pull requests`, output: `Linked PRs: ${(STACK[repoOf(w.id)] ?? 'dotnet') === 'node' ? 'customer-portal' : repoOf(w.id)} merged`, ms: ms(700) },
    );
  }
  steps.push(
    { think: `I derive the cases from the acceptance criteria and the merged changes, then run them against ${h.label} through the API and the portal.` },
    { say: `**Test cases for AB#${w.id} on ${h.label}**\n\n| Case | What |\n| --- | --- |\n${s.cases.map(([id, what]) => `| ${id} | ${what} |`).join('\n')}` },
    { progress: `${s.cases[0][0]}: ${s.cases[0][1]}`, done: 0, total },
    { console: `$ curl -s -X ${s.api.method} ${h.api}${s.api.path} -H "Authorization: Bearer ***"${s.api.body ? ` -d '${s.api.body}'` : ''}\nHTTP/1.1 ${s.api.status}\n${s.api.response}` },
    { tool: 'curl', category: 'shell', detail: `${s.api.method} ${h.api}${s.api.path}`, output: `${s.api.status}\n${s.api.response}`, ms: ms(900) },
  );
  pages.forEach((p, i) => {
    steps.push({ browser: p.action, detail: p.detail, svg: pageSvg(p.page), pause: ms(1100) });
    if (i < total - 1) {
      steps.push({ progress: `${s.cases[Math.min(i + 1, total - 1)][0]}: ${s.cases[Math.min(i + 1, total - 1)][1]}`, done: i + 1, total });
    }
  });
  steps.push(
    { tool: 'search_datadog_logs', category: 'mcp', detail: `datadog · ${s.logs.query} env:${env === 'staging' ? 'stg' : env}`, output: s.logs.lines.join('\n'), ms: ms(1300) },
    { console: `Datadog ${s.logs.query}\n${s.logs.lines.join('\n')}` },
    { tool: 'query_data', category: 'mcp', detail: `${s.logs.service}-db-${env === 'staging' ? 'stg' : env} · ${s.sql.query}`, output: s.sql.result, ms: ms(800) },
    { progress: 'Documenting the results', done: total, total },
  );
  if (env !== 'local') {
    steps.push(
      { tool: 'createConfluencePage', category: 'mcp', detail: `confluence · ${env === 'staging' ? 'FA test' : 'Technical test'} AB#${w.id} under Payments > Backlog items`, output: page, ms: ms(1200) },
      { system: `Linked the test page to AB#${w.id}.` },
    );
  }
  steps.push({ meta: { pageUrl: env === 'local' ? undefined : page, outcome } });
  const rows = s.cases.map(([id, what], i) => `| ${id} | ${what} | ${outcome === 'failed' && i === 0 ? '❌ failed' : '✅ passed'} |`).join('\n');
  steps.push({
    say: `**${outcome === 'passed' ? 'All cases passed' : 'Some cases failed'}** on ${h.label}.\n\n| Case | What | Result |\n| --- | --- | --- |\n${rows}\n\nEvidence: API responses, ${pages.length} screenshots, Datadog logs ([${s.logs.service}](https://datadog.contoso.example/logs?query=${encodeURIComponent(s.logs.query)})) and the database rows.${env === 'local' ? '' : `\nDocumented in [Confluence](${page}).`}`,
  });
  return steps;
}

export function startImplement(w: DemoItem, repo: string, mode: 'container' | 'local' | 'vscode' = 'container', model?: string, opts: ScriptOptions = {}): RunSnapshot {
  const hostPath = `C:\\dev\\_orrery\\${repo}-AB${w.id}`;
  const vscodeUrl = `vscode://file/${hostPath.replace(/\\/g, '/')}`;
  if (mode === 'vscode') {
    return startRun({
      kind: 'implement',
      title: `VS Code hand-off: AB#${w.id} ${w.title}`,
      meta: { ...workItemMeta(w), repo, branch: branchFor(w), implementMode: mode, hostPath, vscodeUrl, model: undefined },
      script: [
        { system: `Preparing ${repo} for branch ${branchFor(w)}...` },
        { run: () => pickUp(w.id) },
        { tool: 'git worktree add', category: 'shell', detail: `git worktree add ${hostPath} -b ${branchFor(w)} origin/main`, output: `Preparing worktree (new branch '${branchFor(w)}')`, ms: 900 },
        { tool: 'create', category: 'edit', detail: `.github/prompts/ab-${w.id}.prompt.md`, output: 'Prompt with the work item, its acceptance criteria and the repository conventions', ms: 500 },
        { say: `The branch is ready in \`${hostPath}\`. Open it in VS Code and run \`/ab-${w.id}\` in Copilot agent mode.` },
      ],
    });
  }
  return startRun({
    kind: 'implement',
    title: `AB#${w.id} ${w.title}`,
    meta: { ...workItemMeta(w), repo, branch: branchFor(w), implementMode: mode, model: model ?? 'claude-sonnet-4.5', hostPath: mode === 'local' ? hostPath : undefined, vscodeUrl },
    script: implementScript(w, repo, {
      ...opts,
      onPr: (url) => {
        opts.onPr?.(url);
        notify({ kind: 'prReady', title: `AB#${w.id} ready for review`, body: url, link: url, tag: `pr-${w.id}` });
      },
    }),
  });
}

const TEST_LABEL: Record<TestEnvironment, string> = { dev: 'Technical test', local: 'Local test', staging: 'FA test' };

export function startTest(w: DemoItem, env: TestEnvironment, opts: ScriptOptions & { outcome?: 'passed' | 'failed'; repo?: string; title?: string } = {}): RunSnapshot {
  return startRun({
    kind: 'test',
    title: opts.title ?? `${TEST_LABEL[env]} AB#${w.id} ${w.title}`,
    meta: { ...workItemMeta(w), environment: env, repo: opts.repo, vscodeUrl: `vscode://file/C:/dev/_orrery/tests/AB${w.id}` },
    script: testScript(w, env, opts),
  });
}

interface Proposal {
  title: string;
  hours: number;
  repo?: string;
}

function proposals(w: WorkItem, instructions?: string): Proposal[] {
  if (w.id === 48295) {
    return [
      { title: 'Reserve the footer height in the invoice PDF layout', hours: 3, repo: 'invoice-worker' },
      { title: 'Snapshot tests of long invoices on A4 and Letter', hours: 2, repo: 'invoice-worker' },
      { title: 'Technical test', hours: 1 },
      { title: 'Deploy to stg', hours: 0.5 },
    ];
  }
  if (w.id === 48300) {
    return [
      { title: 'Wallet payment method in the PSP client', hours: 6, repo: 'payments-api' },
      { title: 'Apple Pay domain verification file', hours: 1, repo: 'customer-portal' },
      { title: 'Wallet buttons on the checkout page', hours: 5, repo: 'customer-portal' },
      { title: 'Technical test', hours: 2 },
      { title: 'Deploy to stg', hours: 0.5 },
    ];
  }
  const one = /one task|single task/i.test(instructions ?? '');
  const short = w.title.replace(/^(add|show|let|support)\s+/i, '');
  return one
    ? [
        { title: `Implement: ${short}`, hours: 6, repo: 'payments-api' },
        { title: 'Technical test', hours: 2 },
        { title: 'Deploy to stg', hours: 0.5 },
      ]
    : [
        { title: `API and domain: ${short}`, hours: 5, repo: 'payments-api' },
        { title: `Billing BFF contract for ${short.toLowerCase()}`, hours: 2, repo: 'billing-bff' },
        { title: `Portal UI: ${short}`, hours: 4, repo: 'customer-portal' },
        { title: 'Technical test', hours: 2 },
        { title: 'Deploy to stg', hours: 0.5 },
      ];
}

function subtaskScript(w: WorkItem, instructions: string | undefined, auto: boolean): Step[] {
  const list = proposals(w, instructions);
  const total = list.reduce((s, p) => s + p.hours, 0);
  const table = `| # | Task | Hours | Repository |\n| --- | --- | --- | --- |\n${list.map((p, i) => `| ${i + 1} | ${p.title} | ${p.hours} | ${p.repo ?? '-'} |`).join('\n')}\n\n**Total: ${total} h**`;
  const create: Step[] = [
    { status: 'subtasking' },
    ...list.map((p, i): Step => ({ progress: `Creating ${p.title}`, done: i, total: list.length, pause: 150 })),
    {
      run: () => {
        for (const p of list) {
          addTask(w.id, p.title, p.hours, p.repo);
        }
        const tasking = tasksOf(w.id).find((t) => /^tasking$/i.test(t.title));
        if (!tasking) {
          const t = addTask(w.id, 'Tasking', 1);
          updateItem(t.id, { state: 'Closed', remainingWork: 0, completedWork: 1, assignedTo: who(ME) });
        }
      },
    },
    { tool: 'wit_add_child_work_items', category: 'mcp', detail: `ado · ${list.length} tasks under AB#${w.id}`, output: list.map((p) => `Created: ${p.title} (${p.hours} h)`).join('\n'), ms: 1200 },
    { say: `Created ${list.length} tasks under AB#${w.id} (${total} h) and closed the Tasking task. Refresh Work items to see them.` },
  ];
  return [
    { tool: 'wit_get_work_item', category: 'mcp', detail: `ado · AB#${w.id} with its description and comments`, output: `${w.type} ${w.id}: ${w.title}`, ms: 800 },
    { tool: 'grep', category: 'search', detail: 'rg -l "Invoice|Refund|Checkout" src', output: '23 files in 4 repositories', ms: 700 },
    ...(instructions ? [{ think: `Taking the instructions into account: "${instructions.slice(0, 200)}".` } as Step] : []),
    { think: 'Splitting by repository keeps each pull request reviewable; process tasks (Technical test, Deploy to stg) follow the team template.' },
    { say: `Proposed split of **AB#${w.id} ${w.title}**:\n\n${table}` },
    ...(auto
      ? create
      : [
          {
            ask: 'Shall I create these tasks in Azure DevOps? Reply **yes**, or tell me what to change.',
            then: (reply: string): Step[] =>
              /^\s*(no|cancel|stop)\b/i.test(reply)
                ? [{ say: 'Understood, nothing was created. Tell me how you want it split and I will propose again.' }]
                : [...(/^\s*(yes|ok|go|create|sure|y)\b/i.test(reply) ? [] : [{ say: `Adjusted the split with your note ("${reply.slice(0, 80)}").` } as Step]), ...create],
          } as Step,
        ]),
  ];
}

function startSubtask(w: DemoItem, instructions?: string, auto = false): RunSnapshot {
  return startRun({
    kind: 'subtask',
    title: `${auto ? 'Estimating' : 'Subtasking'} AB#${w.id} ${w.title}`,
    meta: workItemMeta(w),
    script: subtaskScript(w, instructions, auto),
  });
}

// ---------- history ----------

/** Turns a script into a finished transcript for seeded runs. */
export function transcriptOf(steps: Step[], at: number): { transcript: Omit<ChatMessage, 'ts'>[]; meta: Partial<RunMeta> } {
  const transcript: Omit<ChatMessage, 'ts'>[] = [];
  const meta: Partial<RunMeta> = {};
  steps.forEach((s, i) => {
    if ('say' in s) {
      transcript.push({ role: 'agent', text: s.say });
    } else if ('think' in s) {
      transcript.push({ role: 'thought', text: s.think });
    } else if ('system' in s) {
      transcript.push({ role: 'system', text: s.system });
    } else if ('tool' in s) {
      const t = at + i * 15_000;
      transcript.push({ role: 'tool', text: '', tool: { id: newId('tool'), title: s.tool, category: s.category ?? 'tool', status: s.fail ? 'failed' : 'completed', detail: s.detail, output: s.output, startedAt: t, endedAt: t + (s.ms ?? 900) } });
    } else if ('meta' in s) {
      Object.assign(meta, s.meta);
    }
  });
  return { transcript, meta };
}

export function seedImplement(w: DemoItem, repo: string, at: number): RunSnapshot {
  const steps = implementScript(w, repo).filter((s) => !('run' in s));
  const { transcript, meta } = transcriptOf(steps, at - 20 * MINUTE);
  return seedRun({ kind: 'implement', title: `AB#${w.id} ${w.title}`, status: 'done', at, transcript, meta: { ...workItemMeta(w), ...meta, repo, branch: branchFor(w), implementMode: 'container', endedAt: at } });
}

export function seedTest(w: DemoItem, env: TestEnvironment, at: number, outcome: 'passed' | 'failed' = 'passed', title?: string): RunSnapshot {
  const { transcript, meta } = transcriptOf(testScript(w, env, { outcome }), at - 15 * MINUTE);
  return seedRun({ kind: 'test', title: title ?? `${TEST_LABEL[env]} AB#${w.id} ${w.title}`, status: 'done', at, transcript, meta: { ...workItemMeta(w), ...meta, environment: env, endedAt: at } });
}

{
  const refunds = store.get(STORIES.refunds.id)!;
  const { transcript } = transcriptOf(subtaskScript(refunds, undefined, true).filter((s) => !('run' in s)), Date.now() - 4 * DAY);
  seedRun({ kind: 'subtask', title: `Subtasking AB#${refunds.id} ${refunds.title}`, status: 'done', at: Date.now() - 4 * DAY, transcript, meta: workItemMeta(refunds) });
  seedImplement(store.get(48291)!, 'payments-api', Date.now() - 5 * HOUR);
  seedTest(store.get(TASKS.retryPolicy.id)!, 'local', Date.now() - 3 * DAY + 2 * HOUR);
  seedTest(store.get(48255)!, 'staging', Date.now() - 50 * MINUTE);
}

// ---------- endpoints ----------

const need = (id: string | number): DemoItem => {
  const w = store.get(Number(id));
  if (!w) {
    throw new DemoHttpError(404, `Work item ${id} not found`);
  }
  return w;
};

const estimated = new Set<number>();

route('GET', '/api/workitems', (req) => {
  const area = req.query.get('area') || AREA_NAME;
  const view_ = req.query.get('view') === 'backlog' ? 'backlog' : 'sprint';
  const iteration = ITERATIONS.find((i) => i.id === req.query.get('iteration')) ?? ITERATIONS.find((i) => i.timeFrame === 'current')!;
  const all = [...store.values()];
  const items =
    view_ === 'backlog'
      ? all.filter((w) => w.iterationPath === BACKLOG_PATH || ITERATIONS.find((i) => i.path === w.iterationPath)?.timeFrame === 'future').map((w) => view(w, 'backlog'))
      : all.filter((w) => w.iterationPath === iteration.path).map((w) => view(w, 'sprint'));
  const snapshot: WorkItemSnapshot = {
    area,
    team: { project: PROJECT, team: TEAM, currentIterationName: SPRINT.name },
    view: view_,
    iteration: view_ === 'sprint' ? iteration : undefined,
    iterations: ITERATIONS,
    items,
    source: 'rest',
  };
  return snapshot;
});

route('GET', '/api/workitems/states', (req) => STATES[(req.query.get('type') ?? '').toLowerCase()] ?? STATES.default);

route('PUT', '/api/workitems/:id/state', (req) => {
  const w = need(req.params.id);
  const state = String(req.body.state ?? '').trim();
  if (!state) {
    throw new DemoHttpError(400, 'state is required');
  }
  w.state = state;
  if (req.body.completedWork !== undefined) {
    const hours = Number(req.body.completedWork);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 1000) {
      throw new DemoHttpError(400, 'completedWork must be a number of hours between 0 and 1000');
    }
    w.completedWork = hours;
  }
  if (req.body.closing || req.body.completedWork !== undefined) {
    w.remainingWork = 0;
  }
  return view(w);
});

route('PUT', '/api/workitems/:id/assignee', (req) => {
  const w = need(req.params.id);
  const email = String(req.body.assignee ?? '').trim();
  const person = PEOPLE.find((p) => p.email.toLowerCase() === email.toLowerCase());
  w.assignedTo = email ? (person ? who(person) : { name: email, email }) : undefined;
  return view(w);
});

route('GET', '/api/workitems/members', () => ({ members: PEOPLE.map(who), me: who(ME) }));

route('GET', '/api/workitems/search', (req) => {
  const q = (req.query.get('q') ?? '').trim().toLowerCase().replace(/^ab#/, '');
  if (!q) {
    return { items: [] };
  }
  const words = q.split(/\s+/);
  const found = [...store.values()]
    .filter((w) => String(w.id).startsWith(q) || words.every((x) => w.title.toLowerCase().includes(x)))
    .sort((a, b) => b.id - a.id)
    .slice(0, 25);
  return { items: found.map((w) => ({ id: w.id, title: w.title, type: w.type, state: w.state, parentId: w.parentId })) };
});

route('GET', '/api/workitems/deploy-suggestions', (req) => {
  const env = req.query.get('env');
  if (env !== 'stg' && env !== 'prd') {
    throw new DemoHttpError(400, 'env must be stg or prd');
  }
  const sprint = [...store.values()].filter((w) => w.iterationPath === SPRINT.path);
  return {
    items: sprint
      .filter((w) => w.type === 'Task' && isOpen(w.state) && deployEnvOf(w.title) === env)
      .map((w) => ({ id: w.id, title: w.title, type: w.type, state: w.state, parentId: w.parentId, parentTitle: w.parentId ? store.get(w.parentId)?.title : undefined })),
  };
});

const hitOf = (w: DemoItem): { id: number; title: string; type: string; state: string; url: string } => ({ id: w.id, title: w.title, type: w.type, state: w.state, url: w.url });

route('GET', '/api/workitems/:id/deploy-task', (req) => {
  const env = req.query.get('env');
  if (env !== 'stg' && env !== 'prd') {
    throw new DemoHttpError(400, 'env must be stg or prd');
  }
  const w = need(req.params.id);
  const parent = w.type === 'Task' ? (w.parentId ? store.get(w.parentId) : undefined) : w;
  if (!parent) {
    throw new DemoHttpError(400, `AB#${w.id} has no user story or bug above it`);
  }
  const matching = [...store.values()].filter((t) => t.parentId === parent.id && t.type === 'Task' && deployEnvOf(t.title) === env);
  const existing = matching.find((t) => isOpen(t.state)) ?? matching.sort((a, b) => b.id - a.id)[0];
  return { parent: hitOf(parent), existing: existing && { ...hitOf(existing), parentId: parent.id, parentTitle: parent.title }, title: `Deploy to ${env}` };
});

route('POST', '/api/workitems/:id/tasks', (req) => {
  const title = String(req.body.title ?? '').trim();
  if (!title || title.length > 255) {
    throw new DemoHttpError(400, 'title is required (255 characters at most)');
  }
  const parent = need(req.params.id);
  if (parent.type === 'Task') {
    throw new DemoHttpError(400, 'A task goes under a user story or bug, not under another task');
  }
  const t = addTask(parent.id, title, 0);
  t.originalEstimate = undefined;
  t.remainingWork = undefined;
  if (req.body.assignToMe !== false) {
    t.assignedTo = who(ME);
  }
  return { ...hitOf(t), parentId: parent.id, parentTitle: parent.title };
});

route('POST', '/api/workitems/:id/implement', (req) => {
  const w = need(req.params.id);
  const repo = String(req.body.repo ?? '');
  if (!repo) {
    throw new DemoHttpError(400, 'Pick one of the repositories configured in Settings');
  }
  const mode = (req.body.mode ?? 'container') as 'container' | 'local' | 'vscode';
  if (!['container', 'local', 'vscode'].includes(mode)) {
    throw new DemoHttpError(400, 'mode must be container, local or vscode');
  }
  if (taskActions(w)?.implement === false || w.type !== 'Task') {
    throw new DemoHttpError(400, `AB#${w.id} "${w.title}" (${w.state}) is not a task to implement`);
  }
  if (!w.repo && REPOS.some((r) => r.name === repo)) {
    w.repo = repo;
  }
  return startImplement(w, repo, mode, typeof req.body.model === 'string' ? req.body.model : undefined);
});

route('POST', '/api/workitems/:id/subtask', (req) => startSubtask(need(req.params.id), typeof req.body.instructions === 'string' && req.body.instructions.trim() ? req.body.instructions.trim() : undefined));

route('POST', '/api/workitems/sprint-estimate', (req) => {
  const iteration = ITERATIONS.find((i) => i.id === req.body.iteration) ?? ITERATIONS.find((i) => i.timeFrame === 'current')!;
  const parents = [...store.values()].filter((w) => w.iterationPath === iteration.path && w.type !== 'Task');
  const skipped: { id: number; reason: string }[] = [];
  let started = 0;
  for (const p of parents) {
    if (!isOpen(p.state)) {
      skipped.push({ id: p.id, reason: 'done' });
    } else if (tasksOf(p.id).length || estimated.has(p.id)) {
      skipped.push({ id: p.id, reason: 'already tasked' });
    } else {
      estimated.add(p.id);
      startSubtask(p, undefined, true);
      started++;
    }
  }
  let filled = 0;
  for (const t of [...store.values()].filter((w) => w.iterationPath === iteration.path && w.type === 'Task' && w.originalEstimate === undefined)) {
    t.originalEstimate = 0.5;
    t.remainingWork ??= 0.5;
    filled++;
  }
  return { started, filled, skipped };
});

route('POST', '/api/workitems/:id/test', (req) => {
  const w = need(req.params.id);
  const env = req.body.environment as TestEnvironment;
  if (!['dev', 'staging', 'local'].includes(env)) {
    throw new DemoHttpError(400, 'environment must be dev, staging or local');
  }
  if (env === 'local' && !req.body.repo) {
    throw new DemoHttpError(400, 'Pick one of the repositories configured in Settings to test locally');
  }
  const allowed = taskActions(w)?.test;
  if (allowed && !allowed.includes(env)) {
    throw new DemoHttpError(400, `AB#${w.id} "${w.title}" has no ${env} test${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
  }
  return startTest(w, env, { repo: typeof req.body.repo === 'string' ? req.body.repo : undefined });
});

route('GET', '/api/releases', (req) => {
  const ids = (req.query.get('ids') ?? '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  const out: Record<number, ReleaseStatus> = {};
  for (const id of ids) {
    out[id] = releases.get(id) ?? { checkedAt: Date.now(), merged: 0, untagged: 0, releases: [], stg: false, prd: false };
  }
  if (req.query.get('refresh') === '1') {
    setTimeout(() => ids.forEach((id) => emit('releases', { id })), 1200);
  }
  return out;
});

