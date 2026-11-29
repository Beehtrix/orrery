/**
 * Deployments of gitops-config components: seeded history plus new releases that walk through the pipeline,
 * the release PR, the approvals, the merge and the Argo CD rollout on their own.
 */
import type { Analysis, ComponentState, DeployEnv, Deployment } from '../../pages/deployments/shared';
import type { PersonRef } from '../../types';
import { DemoHttpError, route } from '../router';
import { ago, DAY, emit, HOUR, MINUTE, notify } from '../util';
import { ADO_BASE, FA, ME, PEOPLE, PO, PROJECT, prUrl, REPOS, STORIES, TASKS } from '../world';
import { parentIdOf } from './workitems';

type Pr = NonNullable<Deployment['pr']>;
type Reviewer = Pr['reviewers'][number];
type Contributor = NonNullable<Pr['contributors']>[number];
type Announcement = Deployment['draft'];
type LinkedPr = Analysis['prs'][number];

interface DemoDeployment extends Omit<Deployment, 'warning' | 'draft' | 'argocd'> {
  signOff?: PersonRef[];
}

const [, PRIYA, MARCUS, , DIEGO] = PEOPLE;
const ENV_LONG: Record<DeployEnv, string> = { stg: 'staging', prd: 'production' };
const ARGO: Record<DeployEnv, string> = { stg: 'https://argocd.stg.contoso.example', prd: 'https://argocd.prd.contoso.example' };
const APPROVERS_GROUP = `[${PROJECT}]\\Kube Services Approvers`;

const STATES: Record<string, ComponentState> = {
  'payments-api': { component: 'payments-api', services: ['payments-api', 'payments-api-worker'], dev: 'v2.14.0', stg: 'v2.13.2', prd: 'v2.13.1' },
  'invoice-worker': { component: 'invoice-worker', services: ['invoice-worker', 'invoice-pdf-renderer'], dev: 'v1.9.0', stg: 'v1.9.0', prd: 'v1.8.2' },
  'billing-bff': { component: 'billing-bff', services: ['billing-bff'], dev: 'v3.2.0', stg: 'v3.2.0', prd: 'v3.1.5' },
  'customer-portal': { component: 'customer-portal', services: ['customer-portal', 'customer-portal-ssr'], dev: 'v5.7.0', stg: 'v5.6.1', prd: 'v5.6.1' },
  'notification-hub': { component: 'notification-hub', services: ['notification-hub'], dev: 'v0.9.3', stg: 'v0.9.2', prd: 'v0.9.2' },
  'ledger-sync': { component: 'ledger-sync', services: ['ledger-sync', 'ledger-sync-cron'], dev: 'v4.0.1', stg: 'v4.0.1', prd: 'v3.9.8' },
  'fraud-scoring': { component: 'fraud-scoring', services: ['fraud-scoring'], dev: 'v1.3.0', stg: 'v1.2.4', prd: 'v1.2.4' },
};

interface DemoItem {
  id: number;
  title: string;
  type: 'Task' | 'User Story';
  parentId?: number;
  prs: { repo: string; number: number; title: string; merged: boolean; tag?: string }[];
}

const EXPIRY = { id: 48174, title: 'Card expiry reminder banner in the customer portal' };
const LEDGER = { id: 48160, title: 'Nightly ledger reconciliation export' };

const ITEMS: DemoItem[] = [
  { ...TASKS.refundApi, parentId: TASKS.refundApi.parent, type: 'Task', prs: [{ repo: 'payments-api', number: 412, title: 'Add POST /refunds with partial amount validation', merged: true, tag: 'v2.14.0' }] },
  { ...TASKS.refundUi, parentId: TASKS.refundUi.parent, type: 'Task', prs: [{ repo: 'customer-portal', number: 287, title: 'Refund dialog with partial amounts', merged: true, tag: 'v5.7.0' }] },
  { ...TASKS.refundTest, parentId: TASKS.refundTest.parent, type: 'Task', prs: [] },
  { ...TASKS.invoiceLang, parentId: TASKS.invoiceLang.parent, type: 'Task', prs: [{ repo: 'invoice-worker', number: 156, title: 'Pick the invoice PDF template from the customer locale', merged: true, tag: 'v1.9.0' }] },
  { ...TASKS.invoiceBff, parentId: TASKS.invoiceBff.parent, type: 'Task', prs: [{ repo: 'billing-bff', number: 203, title: 'Expose the customer language on GET /customers/{id}', merged: true, tag: 'v3.2.0' }] },
  { ...TASKS.retryPolicy, parentId: TASKS.retryPolicy.parent, type: 'Task', prs: [{ repo: 'payments-api', number: 419, title: 'Exponential backoff policy for webhook retries', merged: false }] },
  { ...EXPIRY, type: 'Task', prs: [{ repo: 'customer-portal', number: 279, title: 'Card expiry reminder banner', merged: true, tag: 'v5.6.1' }] },
  { ...LEDGER, type: 'Task', prs: [{ repo: 'ledger-sync', number: 88, title: 'Export the nightly reconciliation as CSV', merged: true, tag: 'v4.0.0' }] },
  ...Object.values(STORIES).map((s) => ({ ...s, type: 'User Story' as const, prs: [] })),
];

const componentOf = (repo: string): string | undefined => {
  const c = REPOS.find((r) => r.name === repo)?.component ?? repo;
  return STATES[c] ? c : undefined;
};

/** A task's PRs, or the PRs of all its tasks for a story. */
function prsOf(id: number): LinkedPr[] {
  const item = ITEMS.find((i) => i.id === id);
  if (!item) {
    // A task created during the demo: like the server, it ships its story's pull requests.
    const parent = parentIdOf(id);
    return parent ? prsOf(parent).map((p) => ({ ...p, fromParent: true })) : [];
  }
  const own = item.type === 'User Story' ? ITEMS.filter((i) => i.parentId === id).flatMap((i) => i.prs) : item.prs;
  return own.map((p) => ({ source: 'github', repo: p.repo, number: p.number, url: prUrl(p.repo, p.number), title: p.title, merged: p.merged, tag: p.tag }));
}

const deployments = new Map<string, DemoDeployment>();
const timers = new Map<string, ReturnType<typeof setTimeout>[]>();
let nextRun = 30871;
let nextPr = 9342;

const reviewer = (p: PersonRef, vote = 0, required = false): Reviewer => ({ name: p.name, email: p.email, vote, required });
const contributor = (p: PersonRef, approved: boolean, vote?: number): Contributor => ({ name: p.name, approved, vote });

function releasePr(env: DeployEnv, component: string, tag: string, contributors: Contributor[], extra: Reviewer[] = [], id = nextPr++): Pr {
  const people = contributors.map((c) => {
    const person = PEOPLE.find((p) => p.name === c.name);
    return reviewer(person ?? { name: c.name, email: '' }, c.vote ?? 0, env === 'prd');
  });
  return {
    id,
    title: `Release ${component} ${tag} to ${env}`,
    status: 'active',
    url: `${ADO_BASE}/_git/gitops-config/pullrequest/${id}`,
    reviewers: [...people, ...extra, reviewer({ name: APPROVERS_GROUP, email: '' })],
    contributors,
  };
}

function isApproved(pr: Pr): boolean {
  if (pr.reviewers.some((r) => r.vote < 0)) {
    return false;
  }
  const contributors = pr.contributors ?? [];
  return contributors.length ? contributors.every((c) => c.approved) : pr.reviewers.length > 0 && pr.reviewers.every((r) => r.vote >= 5);
}

function approvalWarning(d: DemoDeployment): string | undefined {
  if (!d.pr) {
    return 'The pull request was not found yet.';
  }
  if (d.approved) {
    return undefined;
  }
  const rejected = d.pr.reviewers.filter((r) => r.vote < 0).map((r) => r.name);
  if (rejected.length) {
    return `Rejected or waiting for author: ${rejected.join(', ')}.`;
  }
  const contributors = d.pr.contributors ?? [];
  const pending = contributors.length ? contributors.filter((c) => !c.approved).map((c) => c.name) : d.pr.reviewers.filter((r) => r.vote < 5).map((r) => r.name);
  return pending.length ? `Waiting for the approval of: ${pending.join(', ')}.` : 'The pull request has no reviewers yet.';
}

function teamsMessage(d: DemoDeployment): Omit<Announcement, 'status'> {
  const people = (d.pr?.contributors ?? []).map((c) => ({ name: c.name, email: PEOPLE.find((p) => p.name === c.name)?.email }));
  const signOff = d.env === 'prd' ? (d.signOff ?? []) : [];
  const lines = [
    d.pr ? `Release PR: ${d.pr.url}` : '',
    people.length ? `Contributors: ${people.map((p) => `@${p.name}`).join(', ')}` : '',
    signOff.length ? `Sign-off: ${signOff.map((p) => `@${p.name}`).join(', ')}` : '',
    d.workItemId ? `Work item: AB#${d.workItemId}${d.workItemTitle ? ` ${d.workItemTitle}` : ''}` : '',
    d.previousTag ? `Currently on ${d.env}: ${d.previousTag}` : '',
    people.length || signOff.length ? 'Please review and approve the PR.' : '',
  ].filter(Boolean);
  const tagged = [...people, ...signOff.filter((s) => !people.some((p) => p.name === s.name))];
  return { title: `${d.component} - ${d.env} - ${d.releaseTag}`, text: lines.join('\n'), people: tagged };
}

function view(d: DemoDeployment): Deployment {
  return {
    ...d,
    warning: approvalWarning(d),
    draft: d.announcement ?? { status: 'held', ...teamsMessage(d) },
    argocd: d.services.map((s) => ({ service: s, url: `${ARGO[d.env]}/applications/argocd/${s}` })),
  };
}

function log(d: DemoDeployment, text: string, level?: 'info' | 'warn' | 'error', at = Date.now()): void {
  d.events.push({ at, text, level });
}

function save(d: DemoDeployment): Deployment {
  d.updatedAt = Date.now();
  emit('deploy', { id: d.id, status: d.status });
  return view(d);
}

function tell(d: DemoDeployment, kind: 'deployment' | 'prReady', what: string, body: string): void {
  notify({ kind, title: `${d.component} ${d.releaseTag} ${what}`, body, link: `/deployments/${d.id}`, tag: `deploy-${d.id}` });
}

function later(d: DemoDeployment, ms: number, fn: () => void): void {
  const t = setTimeout(() => {
    if (deployments.get(d.id) === d && d.status !== 'cancelled') {
      fn();
    }
  }, ms);
  timers.set(d.id, [...(timers.get(d.id) ?? []), t]);
}

function need(id: string): DemoDeployment {
  const d = deployments.get(id);
  if (!d) {
    throw new DemoHttpError(404, 'Deployment not found.');
  }
  return d;
}

function sendAnnouncement(d: DemoDeployment, edit: { title?: string; text?: string } = {}): void {
  const a = view(d).draft;
  d.announcement = { ...a, title: edit.title?.trim() || a.title, text: edit.text?.trim() || a.text, status: 'sent', sendAt: undefined, sentAt: Date.now(), error: undefined };
  log(d, 'Posted the announcement to #northwind-dev.');
}

/** Approves one contributor (and their reviewer vote); moves to ready-to-merge once everyone approved. */
function approve(d: DemoDeployment, name: string, vote = 10): void {
  if (!d.pr || (d.status !== 'awaiting-approval' && d.status !== 'ready-to-merge')) {
    return;
  }
  d.pr.contributors = d.pr.contributors?.map((c) => (c.name === name ? { ...c, approved: true, vote } : c));
  d.pr.reviewers = d.pr.reviewers.map((r) => (r.name === name ? { ...r, vote } : r));
  log(d, `${name} approved the pull request.`);
  d.approved = isApproved(d.pr);
  if (d.approved) {
    d.status = 'ready-to-merge';
    log(d, 'Every reviewer approved. Ready to merge.');
    tell(d, 'prReady', 'is approved', `Every reviewer approved. Merge it to ship to ${ENV_LONG[d.env]}.`);
  }
  save(d);
}

/** Pipeline, release PR, announcement countdown, then the approvals, as the poller would see them. */
function simulate(d: DemoDeployment, announce = true): void {
  later(d, 4500, () => {
    log(d, 'The release pipeline succeeded.');
    d.status = 'awaiting-approval';
    tell(d, 'deployment', '- pipeline succeeded', 'The release PR is waiting for approval.');
    save(d);
  });
  later(d, 7000, () => {
    const teammate = d.component === 'customer-portal' ? DIEGO : d.component === 'invoice-worker' || d.component === 'billing-bff' ? PRIYA : MARCUS;
    const contributors = [contributor(ME, true, 10), contributor(teammate, false)];
    if (d.env === 'prd') {
      contributors.push(contributor(PO, false), contributor(FA, false));
    }
    d.pr = releasePr(d.env, d.component, d.releaseTag, contributors);
    d.approved = false;
    log(d, `Found pull request ${d.pr.id}.`);
    if (announce) {
      d.announcement = { status: 'pending', ...teamsMessage(d), sendAt: Date.now() + 10_000 };
      log(d, 'Release announcement ready; it is sent in 10 seconds unless you edit or cancel it.');
      tell(d, 'deployment', '- release PR is open', 'The release announcement goes out in 10 seconds.');
    }
    save(d);
  });
  later(d, 17_300, () => {
    if (d.announcement?.status === 'pending') {
      sendAnnouncement(d);
      save(d);
    }
  });
  const contributors = (): string[] => (d.pr?.contributors ?? []).filter((c) => !c.approved).map((c) => c.name);
  later(d, 13_000, () => {
    const first = contributors()[0];
    if (first) {
      approve(d, first);
    }
  });
  later(d, 20_000, () => {
    for (const name of contributors()) {
      approve(d, name, name === FA.name ? 5 : 10);
    }
  });
}

function rollOut(d: DemoDeployment): void {
  const [first] = d.services;
  later(d, 2500, () => {
    d.rollout = { method: 'argocd', checkedAt: Date.now(), ok: false, detail: `Progressing: ${first} 1/3 pods on ${d.releaseTag}, sync in progress` };
    log(d, `Argo CD is syncing ${d.services.join(', ')}.`);
    save(d);
  });
  later(d, 5500, () => {
    d.rollout = { method: 'argocd', checkedAt: Date.now(), ok: false, detail: `Progressing: ${first} 3/3 pods ready, waiting for the health check` };
    save(d);
  });
  later(d, 8500, () => {
    d.status = 'deployed';
    d.rollout = {
      method: 'argocd',
      checkedAt: Date.now(),
      ok: true,
      detail: `Synced and Healthy: ${d.services.join(', ')} run ${d.releaseTag}`,
      versions: d.services.map((s) => ({ service: s, version: d.releaseTag })),
    };
    STATES[d.component] = { ...STATES[d.component], [d.env]: d.releaseTag };
    log(d, `Rolled out: ${d.rollout.detail}`);
    tell(d, 'deployment', `is live on ${ENV_LONG[d.env]}`, 'The rollout is confirmed.');
    save(d);
  });
}

// ---------- seeded history ----------

function seed(d: Omit<DemoDeployment, 'id' | 'updatedAt' | 'events' | 'services' | 'runUrl'> & { id: string }, events: [number, string, ('warn' | 'error')?][]): void {
  const full: DemoDeployment = {
    ...d,
    services: STATES[d.component].services,
    runUrl: d.runId ? `${ADO_BASE}/_build/results?buildId=${d.runId}` : undefined,
    updatedAt: Math.max(d.createdAt, ...events.map((e) => e[0])),
    events: [],
  };
  events.forEach(([at, text, level]) => log(full, text, level, at));
  deployments.set(full.id, full);
}

function seedAll(): void {
  const refundsPr = releasePr('stg', 'payments-api', 'v2.14.0', [contributor(ME, true, 10), contributor(MARCUS, true, 10), contributor(DIEGO, true)], [reviewer(PRIYA, 5)]);
  const t1 = ago(42 * MINUTE);
  seed(
    {
      id: 'dep-refunds-stg',
      createdAt: t1,
      status: 'ready-to-merge',
      env: 'stg',
      component: 'payments-api',
      workItemId: TASKS.refundApi.id,
      workItemTitle: TASKS.refundApi.title,
      taskTag: 'v2.14.0',
      releaseTag: 'v2.14.0',
      previousTag: 'v2.13.2',
      runId: 30866,
      pr: refundsPr,
      approved: true,
    },
    [
      [t1, 'Queued the dev-to-stg release pipeline for payments-api v2.14.0 (run 30866).'],
      [t1 + 4 * MINUTE, 'The release pipeline succeeded.'],
      [t1 + 5 * MINUTE, `Found pull request ${refundsPr.id}.`],
      [t1 + 5 * MINUTE, 'Release announcement ready; it is sent in 10 seconds unless you edit or cancel it.'],
      [t1 + 5 * MINUTE + 10_000, 'Posted the announcement to #northwind-dev.'],
      [t1 + 18 * MINUTE, `${MARCUS.name} approved the pull request.`],
      [t1 + 31 * MINUTE, `${DIEGO.name} approved the pull request.`],
      [t1 + 31 * MINUTE, 'Every reviewer approved. Ready to merge.'],
    ],
  );

  const invoicePr = releasePr('prd', 'invoice-worker', 'v1.9.0', [contributor(ME, true, 10), contributor(PRIYA, true, 10), contributor(PO, false), contributor(FA, false)]);
  const t2 = ago(95 * MINUTE);
  seed(
    {
      id: 'dep-invoices-prd',
      createdAt: t2,
      status: 'awaiting-approval',
      env: 'prd',
      component: 'invoice-worker',
      workItemId: TASKS.invoiceLang.id,
      workItemTitle: TASKS.invoiceLang.title,
      taskTag: 'v1.9.0',
      releaseTag: 'v1.9.0',
      previousTag: 'v1.8.2',
      runId: 30859,
      pr: invoicePr,
      approved: false,
      signOff: [PO, FA],
    },
    [
      [t2, 'Queued the stg-to-prd release pipeline for invoice-worker v1.9.0 (run 30859).'],
      [t2 + 5 * MINUTE, 'The release pipeline succeeded.'],
      [t2 + 6 * MINUTE, `Found pull request ${invoicePr.id}.`],
      [t2 + 6 * MINUTE, 'Release announcement ready; it is sent in 10 seconds unless you edit or cancel it.'],
      [t2 + 6 * MINUTE + 10_000, 'Posted the announcement to #northwind-dev.'],
      [t2 + 22 * MINUTE, `${PRIYA.name} approved the pull request.`],
    ],
  );

  const bffPr = releasePr('stg', 'billing-bff', 'v3.2.0', [contributor(PRIYA, true, 10), contributor(ME, true, 10)]);
  bffPr.status = 'completed';
  const t3 = ago(3 * HOUR + 20 * MINUTE);
  seed(
    {
      id: 'dep-bff-stg',
      createdAt: t3,
      status: 'deployed',
      env: 'stg',
      component: 'billing-bff',
      workItemId: TASKS.invoiceBff.id,
      workItemTitle: TASKS.invoiceBff.title,
      taskTag: 'v3.2.0',
      releaseTag: 'v3.2.0',
      previousTag: 'v3.1.5',
      runId: 30848,
      pr: bffPr,
      approved: true,
      mergedAt: t3 + 34 * MINUTE,
      rollout: { method: 'argocd', checkedAt: t3 + 41 * MINUTE, ok: true, detail: 'Synced and Healthy: billing-bff runs v3.2.0', versions: [{ service: 'billing-bff', version: 'v3.2.0' }] },
    },
    [
      [t3, 'Queued the dev-to-stg release pipeline for billing-bff v3.2.0 (run 30848).'],
      [t3 + 4 * MINUTE, 'The release pipeline succeeded.'],
      [t3 + 5 * MINUTE, `Found pull request ${bffPr.id}.`],
      [t3 + 5 * MINUTE + 10_000, 'Posted the announcement to #northwind-dev.'],
      [t3 + 29 * MINUTE, 'Every reviewer approved. Ready to merge.'],
      [t3 + 34 * MINUTE, 'Merged the pull request.'],
      [t3 + 41 * MINUTE, 'Rolled out: Synced and Healthy: billing-bff runs v3.2.0'],
    ],
  );

  const portalPr = releasePr('prd', 'customer-portal', 'v5.6.1', [contributor(DIEGO, true, 10), contributor(PO, true, 10), contributor(FA, true, 10)]);
  portalPr.status = 'completed';
  const t4 = ago(DAY + 2 * HOUR);
  seed(
    {
      id: 'dep-portal-prd',
      createdAt: t4,
      status: 'deployed',
      env: 'prd',
      component: 'customer-portal',
      workItemId: EXPIRY.id,
      workItemTitle: EXPIRY.title,
      taskTag: 'v5.6.1',
      releaseTag: 'v5.6.1',
      previousTag: 'v5.5.0',
      runId: 30811,
      pr: portalPr,
      approved: true,
      mergedAt: t4 + 2 * HOUR,
      signOff: [PO, FA],
      rollout: {
        method: 'argocd',
        checkedAt: t4 + 2 * HOUR + 6 * MINUTE,
        ok: true,
        detail: 'Synced and Healthy: customer-portal, customer-portal-ssr run v5.6.1',
        versions: [
          { service: 'customer-portal', version: 'v5.6.1' },
          { service: 'customer-portal-ssr', version: 'v5.6.1' },
        ],
      },
    },
    [
      [t4, 'Queued the stg-to-prd release pipeline for customer-portal v5.6.1 (run 30811).'],
      [t4 + 6 * MINUTE, 'The release pipeline succeeded.'],
      [t4 + 7 * MINUTE, `Found pull request ${portalPr.id}.`],
      [t4 + 7 * MINUTE + 10_000, 'Posted the announcement to #northwind-dev.'],
      [t4 + 85 * MINUTE, 'Every reviewer approved. Ready to merge.'],
      [t4 + 2 * HOUR, 'Merged the pull request.'],
      [t4 + 2 * HOUR + 6 * MINUTE, 'Rolled out: Synced and Healthy: customer-portal, customer-portal-ssr run v5.6.1'],
    ],
  );

  const t5 = ago(4 * DAY + 3 * HOUR);
  seed(
    {
      id: 'dep-ledger-stg',
      createdAt: t5,
      status: 'failed',
      env: 'stg',
      component: 'ledger-sync',
      workItemId: LEDGER.id,
      workItemTitle: LEDGER.title,
      taskTag: 'v4.0.0',
      releaseTag: 'v4.0.0',
      previousTag: 'v3.9.8',
      runId: 30742,
      approved: false,
      error: 'The release pipeline failed: helm lint rejected values-stg.yaml (resources.limits.memory: "1Gi " is not a valid quantity).',
    },
    [
      [t5, 'Queued the dev-to-stg release pipeline for ledger-sync v4.0.0 (run 30742).'],
      [t5 + 3 * MINUTE, 'The release pipeline failed: helm lint rejected values-stg.yaml (resources.limits.memory: "1Gi " is not a valid quantity).', 'error'],
    ],
  );

  for (const d of deployments.values()) {
    if (d.pr) {
      d.announcement = { status: 'sent', ...teamsMessage(d), sentAt: (d.events.find((e) => e.text.startsWith('Posted'))?.at ?? d.createdAt) };
    }
  }
}

seedAll();

const list = (): DemoDeployment[] => [...deployments.values()].sort((a, b) => b.createdAt - a.createdAt);

// ---------- endpoints ----------

route('GET', '/api/deploy', () => ({ items: list().map(view) }));

route('GET', '/api/deploy/components', () => Object.keys(STATES).sort());

route('GET', '/api/deploy/components/:component', (req) => {
  const s = STATES[req.params.component];
  if (!s) {
    throw new DemoHttpError(404, `"${req.params.component}" is not a component of gitops-config.`);
  }
  return s;
});

route('GET', '/api/deploy/analyze', (req): Analysis => {
  const id = Number(req.query.get('workItemId'));
  if (!Number.isInteger(id) || id <= 0) {
    throw new DemoHttpError(400, 'workItemId is required');
  }
  const item = ITEMS.find((i) => i.id === id);
  const prs = prsOf(id);
  const componentTags: Record<string, string> = {};
  for (const p of prs) {
    const c = componentOf(p.repo);
    if (c && p.merged && p.tag) {
      componentTags[c] = p.tag;
    }
  }
  const suggested = [...new Set(prs.map((p) => componentOf(p.repo)).filter((c): c is string => !!c))];
  return {
    workItem: { id, title: item?.title ?? `Work item ${id}`, type: item?.type ?? 'Task', parentId: item?.parentId },
    prs,
    taskTag: prs.find((p) => p.merged && p.tag)?.tag,
    componentTags,
    components: Object.keys(STATES).sort(),
    suggested,
    remembered: false,
    repos: [...new Set(prs.map((p) => p.repo))],
    states: suggested.map((c) => STATES[c]),
  };
});

route('GET', '/api/deploy/:id', (req) => view(need(req.params.id)));

route('POST', '/api/deploy', (req) => {
  const b = req.body as { env?: string; component?: string; workItemId?: number; workItemTitle?: string; taskTag?: string; area?: string };
  if (b.env !== 'stg' && b.env !== 'prd') {
    throw new DemoHttpError(400, 'env must be stg or prd');
  }
  const env: DeployEnv = b.env;
  const state = b.component ? STATES[b.component] : undefined;
  if (!b.component || !state) {
    throw new DemoHttpError(b.component ? 502 : 400, b.component ? `"${b.component}" is not a component of the ${env} release pipeline.` : 'component is required');
  }
  if (list().some((d) => d.component === b.component && d.env === env && ['queued', 'awaiting-approval', 'ready-to-merge', 'merged'].includes(d.status))) {
    throw new DemoHttpError(502, `A ${env} deployment of ${b.component} is already in progress.`);
  }
  const releaseTag = env === 'stg' ? state.dev : state.stg;
  if (!releaseTag) {
    throw new DemoHttpError(502, `No image tag found for ${b.component} on the ${env === 'stg' ? 'dev' : 'stg'} branch.`);
  }
  const runId = nextRun++;
  const d: DemoDeployment = {
    id: `dep-${runId}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'queued',
    env,
    component: b.component,
    services: state.services,
    workItemId: b.workItemId,
    workItemTitle: b.workItemTitle,
    taskTag: b.taskTag,
    releaseTag,
    previousTag: env === 'stg' ? state.stg : state.prd,
    runId,
    runUrl: `${ADO_BASE}/_build/results?buildId=${runId}`,
    approved: false,
    signOff: env === 'prd' ? [PO, FA] : undefined,
    events: [],
  };
  log(d, `Queued the ${env === 'stg' ? 'dev-to-stg' : 'stg-to-prd'} release pipeline for ${d.component} ${releaseTag} (run ${runId}).`);
  deployments.set(d.id, d);
  simulate(d);
  return save(d);
});

// ---------- watching a release someone else started ----------

const ACTIVE = ['queued', 'awaiting-approval', 'ready-to-merge', 'merged'];
const startedBy = new Map<string, number>();

interface DemoPreview {
  source: 'run' | 'pr';
  url: string;
  env: DeployEnv;
  component: string;
  services: string[];
  releaseTag: string;
  currentTag?: string;
  step: 'pipeline-running' | 'awaiting-approval';
  detail: string;
  startedAt: number;
  runId?: number;
  runUrl?: string;
  pr?: Pr;
  trackedBy?: string;
}

function parseLink(input: string): { kind: 'run'; id: number } | { kind: 'pr'; id: number } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new DemoHttpError(400, 'Paste the link of a release pipeline run or of a release pull request.');
  }
  if (url.hostname !== 'dev.azure.com' && !url.hostname.endsWith('.visualstudio.com')) {
    throw new DemoHttpError(400, 'That is not an Azure DevOps link. Paste the link of a release pipeline run or of a release pull request.');
  }
  if (!url.pathname.toLowerCase().startsWith(new URL(ADO_BASE).pathname.toLowerCase())) {
    throw new DemoHttpError(400, `That link is in another project; releases run in ${new URL(ADO_BASE).pathname.slice(1)} (Settings > Deployments).`);
  }
  const run = Number(url.searchParams.get('buildId'));
  if (url.pathname.includes('/_build/') && run > 0) {
    return { kind: 'run', id: run };
  }
  const pr = /\/_git\/([^/]+)\/pullrequest\/(\d+)/i.exec(url.pathname);
  if (pr && pr[1].toLowerCase() !== 'gitops-config') {
    throw new DemoHttpError(400, `That pull request is in ${pr[1]}; release pull requests are in gitops-config.`);
  }
  if (pr) {
    return { kind: 'pr', id: Number(pr[2]) };
  }
  throw new DemoHttpError(400, 'Paste the link of a release pipeline run (…/_build/results?buildId=…) or of a release pull request (…/pullrequest/…).');
}

/** A release a teammate started: the first component without a release in progress, staging for even ids, production for odd. */
function inspect(link: string): DemoPreview {
  const parsed = parseLink(link);
  const tracked = list().find((d) => (parsed.kind === 'run' ? d.runId === parsed.id : d.pr?.id === parsed.id));
  if (tracked) {
    return {
      source: parsed.kind,
      url: link,
      env: tracked.env,
      component: tracked.component,
      services: tracked.services,
      releaseTag: tracked.releaseTag,
      step: tracked.status === 'queued' ? 'pipeline-running' : 'awaiting-approval',
      detail: STATE_DETAIL[tracked.status] ?? '',
      startedAt: tracked.watched?.startedAt ?? tracked.createdAt,
      runId: tracked.runId,
      runUrl: tracked.runUrl,
      pr: tracked.pr,
      trackedBy: tracked.id,
    };
  }
  const env: DeployEnv = parsed.id % 2 === 0 ? 'stg' : 'prd';
  const component = Object.keys(STATES).find((c) => !list().some((d) => d.component === c && d.env === env && ACTIVE.includes(d.status)) && STATES[c][env === 'stg' ? 'dev' : 'stg']);
  if (!component) {
    throw new DemoHttpError(400, `Every component already has a ${ENV_LONG[env]} release in progress here.`);
  }
  const state = STATES[component];
  const releaseTag = (env === 'stg' ? state.dev : state.stg)!;
  const key = `${parsed.kind}:${parsed.id}`;
  const startedAt = startedBy.get(key) ?? ago(parsed.kind === 'run' ? 6 * MINUTE : 50 * MINUTE);
  startedBy.set(key, startedAt);
  const base = { source: parsed.kind, url: link, env, component, services: state.services, releaseTag, currentTag: state[env], startedAt };
  if (parsed.kind === 'run') {
    return { ...base, step: 'pipeline-running', detail: 'Release › Create release PR › Update image tags', runId: parsed.id, runUrl: link };
  }
  const teammate = component === 'customer-portal' ? DIEGO : PRIYA;
  const contributors = [contributor(teammate, true, 10), contributor(MARCUS, false), ...(env === 'prd' ? [contributor(PO, false)] : [])];
  const pr = { ...releasePr(env, component, releaseTag, contributors, [], parsed.id), url: link };
  return { ...base, step: 'awaiting-approval', detail: `1 of ${contributors.length} contributors approved`, pr };
}

const STATE_DETAIL: Record<string, string> = {
  queued: 'Release pipeline running',
  'awaiting-approval': 'Waiting for approvals',
  'ready-to-merge': 'Every reviewer approved',
  merged: 'Merged; rolling out',
};

route('GET', '/api/deploy/inspect', (req) => inspect(req.query.get('url') ?? ''));

route('POST', '/api/deploy/watch', (req) => {
  const b = req.body as { url?: string; workItemId?: number; workItemTitle?: string };
  const p = inspect(b.url ?? '');
  if (p.trackedBy) {
    return { existing: true, deployment: view(need(p.trackedBy)) };
  }
  const d: DemoDeployment = {
    id: `dep-w${p.runId ?? p.pr!.id}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: p.step === 'pipeline-running' ? 'queued' : 'awaiting-approval',
    env: p.env,
    component: p.component,
    services: p.services,
    workItemId: b.workItemId,
    workItemTitle: b.workItemTitle,
    releaseTag: p.releaseTag,
    previousTag: p.currentTag,
    runId: p.runId,
    runUrl: p.runUrl,
    pr: p.pr,
    approved: false,
    signOff: p.env === 'prd' ? [PO, FA] : undefined,
    watched: { from: p.source, url: p.url, startedAt: p.startedAt },
    events: [],
  };
  const what = p.source === 'run' ? `release pipeline run ${p.runId}` : `release pull request ${p.pr?.id}`;
  log(d, `Watching ${what}: ${p.component} ${p.releaseTag} to ${ENV_LONG[p.env]}, started outside Orrery. The release announcement is not sent automatically.`);
  deployments.set(d.id, d);
  if (p.source === 'run') {
    simulate(d, false);
  } else {
    const waiting = (): string[] => (d.pr?.contributors ?? []).filter((c) => !c.approved).map((c) => c.name);
    later(d, 6000, () => waiting()[0] && approve(d, waiting()[0]));
    later(d, 12_000, () => waiting().forEach((name) => approve(d, name)));
  }
  return { existing: false, deployment: save(d) };
});

route('POST', '/api/deploy/:id/refresh', (req) => {
  const d = need(req.params.id);
  if (d.rollout && d.status === 'merged') {
    d.rollout = { ...d.rollout, checkedAt: Date.now() };
  }
  return save(d);
});

route('POST', '/api/deploy/:id/merge', (req) => {
  const d = need(req.params.id);
  const bypass = (req.body as { bypass?: boolean }).bypass === true;
  if (!d.pr) {
    throw new DemoHttpError(502, 'The pull request was not found yet.');
  }
  if (d.pr.status !== 'active') {
    throw new DemoHttpError(502, `The pull request is ${d.pr.status}.`);
  }
  const warning = approvalWarning(d);
  if (warning && !bypass) {
    throw new DemoHttpError(409, warning);
  }
  if (warning && d.env !== 'stg') {
    throw new DemoHttpError(409, `${warning} Bypassing approvals is only allowed for staging.`);
  }
  d.pr = { ...d.pr, status: 'completed' };
  d.bypassed = !!warning;
  d.status = 'merged';
  d.mergedAt = Date.now();
  d.rollout = { method: 'argocd', checkedAt: Date.now(), ok: false, detail: `Waiting for Argo CD to pick up ${d.releaseTag}` };
  log(d, warning ? `Merged the pull request without all approvals. ${warning}` : 'Merged the pull request.', warning ? 'warn' : undefined);
  tell(d, 'deployment', 'is merged', `Rolling out to ${ENV_LONG[d.env]}.`);
  rollOut(d);
  return save(d);
});

route('POST', '/api/deploy/:id/cancel', (req) => {
  const d = need(req.params.id);
  timers.get(d.id)?.forEach(clearTimeout);
  timers.delete(d.id);
  d.status = 'cancelled';
  if (d.announcement?.status === 'pending') {
    d.announcement = { ...d.announcement, status: 'skipped', sendAt: undefined };
  }
  log(d, 'Stopped tracking. The pipeline and the pull request were not changed.', 'warn');
  return save(d);
});

route('PUT', '/api/deploy/:id/announcement', (req) => {
  const d = need(req.params.id);
  const a = view(d).draft;
  if (a.status === 'sent') {
    throw new DemoHttpError(400, 'The announcement was already sent.');
  }
  const edit = req.body as { title?: string; text?: string };
  d.announcement = { ...a, status: 'held', sendAt: undefined, title: edit.title?.trim() || a.title, text: edit.text?.trim() || a.text };
  return save(d);
});

route('POST', '/api/deploy/:id/announcement/skip', (req) => {
  const d = need(req.params.id);
  if (d.announcement?.status === 'sent') {
    throw new DemoHttpError(400, 'The announcement was already sent.');
  }
  d.announcement = { ...view(d).draft, status: 'skipped', sendAt: undefined };
  log(d, 'Release announcement not sent.');
  return save(d);
});

route('POST', '/api/deploy/:id/announcement/send', (req) => {
  const d = need(req.params.id);
  sendAnnouncement(d, req.body as { title?: string; text?: string });
  return save(d);
});
