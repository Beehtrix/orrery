import type { Catalog, Finding, InstructionsView, LogEntry, MonitoringConfig, Overview, Report, ReportRecord } from '../../pages/monitoring/shared';
import type { DependabotPr, VulnerabilityProject } from '../../pages/monitoring/Security';
import type { EnvHealth, Range, Series, ServiceHealth, ServicesConfig, ServicesView } from '../../pages/monitoring/Services';
import type { ChatMessage, RunSnapshot } from '../../types';
import { DemoHttpError, dispatch, route } from '../router';
import { type Step, seedRun, startRun } from '../runs';
import { DAY, HOUR, MINUTE, emit, newId, notify, sleep } from '../util';
import { DATADOG_URL, DEPENDABOT_PRS, GITHUB_ORG, MCP_NAMES, PEOPLE, SERVICES, SNYK_URL, STORIES, TASKS, ddLogsUrl, prUrl, wiUrl } from '../world';

type Summary = Omit<ReportRecord, 'report'>;

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const ENVS = ['stg', 'prd'];
const slug = (repo: string): string => `${GITHUB_ORG}/${repo}`;

let config: MonitoringConfig = {
  services: [...SERVICES],
  envs: [...ENVS],
  schedule: { type: 'daily', time: '06:30', weekdays: [1, 2, 3, 4, 5] },
  timezone: TIME_ZONE,
  windowStartHour: 6,
  timeoutMinutes: 120,
  githubOrgs: [GITHUB_ORG],
  enabled: true,
  checkDependabot: true,
  checkSnyk: true,
  // customer-portal is left out so a report can offer to save the repository it found.
  serviceRepos: { 'payments-api': slug('payments-api'), 'invoice-worker': slug('invoice-worker'), 'billing-bff': slug('billing-bff') },
};

// ---------- helpers ----------

const utc = (t: number): string => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const iso = (t: number): string => new Date(t).toISOString();

function rng(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) {
    h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cid = (seed: string): string => {
  const r = rng(seed);
  const hex = (n: number): string => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
};

function log(t: number, service: string, env: string, status: string, message: string, seed: string): LogEntry {
  const correlationId = cid(seed);
  return {
    timestamp: iso(t),
    service,
    env,
    status,
    message: `${message} CorrelationId=${correlationId}`,
    correlationId,
    traceId: String(Math.floor(rng(`${seed}-trace`)() * 9e18) + 1e18),
    url: ddLogsUrl(`service:${service} env:${env} @CorrelationId:${correlationId}`),
    correlationUrl: ddLogsUrl(`@CorrelationId:${correlationId}`),
  };
}

/** Report windows of the schedule, newest first (weekdays only; Monday starts on Friday). */
function windows(count: number): { from: number; to: number }[] {
  const d = new Date();
  d.setHours(config.windowStartHour, 0, 0, 0);
  if (d.getTime() + 30 * MINUTE > Date.now()) {
    d.setDate(d.getDate() - 1);
  }
  const out: { from: number; to: number }[] = [];
  while (out.length < count) {
    while (d.getDay() === 0 || d.getDay() === 6) {
      d.setDate(d.getDate() - 1);
    }
    const to = d.getTime();
    d.setDate(d.getDate() - (d.getDay() === 1 ? 3 : 1));
    out.push({ from: d.getTime(), to });
  }
  return out;
}

// ---------- findings ----------

type FindingKey = 'refunds' | 'templates' | 'statement' | 'oom' | 'webhooks' | 'resize' | 'refit';

function makeFinding(key: FindingKey, to: number, scale: number): Finding {
  const h = (hours: number): number => to - hours * HOUR;
  const n = (v: number): number => Math.max(1, Math.round(v * scale));
  switch (key) {
    case 'refunds':
      return {
        id: 'f-refunds-duplicate',
        title: 'Retried partial refunds fail with 500 (unique violation on ix_refunds_idempotency_key)',
        service: 'payments-api',
        env: 'prd',
        severity: 'critical',
        category: 'error',
        occurrences: n(89),
        firstSeen: utc(h(19)),
        lastSeen: utc(h(0.4)),
        description: `\`POST /refunds\` returns **500** when the customer portal retries a partial refund with the same idempotency key. ${n(89)} errors from ${n(23)} customers; the portal shows "Refund failed" although the first refund succeeded, and agents re-issue it by hand.`,
        logs: [
          log(h(0.4), 'payments-api', 'prd', 'error', 'Npgsql.PostgresException (0x80004005): 23505: duplicate key value violates unique constraint "ix_refunds_idempotency_key" at Payments.Api.Refunds.RefundsController.Create', `${to}-r1`),
          log(h(3.2), 'payments-api', 'prd', 'error', 'Unhandled exception for POST /refunds (PaymentId=PAY-88213, Amount=25.00) -> 500', `${to}-r2`),
          log(h(11), 'payments-api', 'prd', 'error', 'Npgsql.PostgresException (0x80004005): 23505: duplicate key value violates unique constraint "ix_refunds_idempotency_key"', `${to}-r3`),
        ],
        evidence: [
          'datadog: service:payments-api env:prd status:error "ix_refunds_idempotency_key" -> 89 logs (baseline 0)',
          'apm: POST /refunds error rate 6.4% (baseline 0.1%)',
          `${MCP_NAMES.db('prd')}: SELECT count(*) FROM refunds WHERE status = 'Pending' AND gateway_reference IS NULL AND created_at < now() - interval '1 hour' -> 12`,
        ],
        rootCause: `\`RefundsController.Create\` inserts the refund before checking the idempotency key (AB#${TASKS.refundApi.id}). The unique index added in migration \`20241118_refund_idempotency\` rejects the retry, and the \`PostgresException\` is not handled, so the API answers 500 instead of returning the existing refund.`,
        dataAnalysis: '12 refunds are stuck in `Pending` without a gateway reference: they are the second attempt of a refund whose first attempt succeeded. No money moved twice; the rows only confuse the portal.',
        fixType: 'code',
        proposedFix: 'Look up the refund by idempotency key first and return it with 200; catch the unique violation (race between two requests) and return the winner. Then close the orphan `Pending` rows.',
        dataFixScript: {
          server: MCP_NAMES.db('prd'),
          database: 'payments',
          script: [
            '-- preview',
            "SELECT id, payment_id, amount, idempotency_key, created_at FROM refunds",
            " WHERE status = 'Pending' AND gateway_reference IS NULL",
            "   AND created_at < now() - interval '1 hour'",
            '   AND EXISTS (SELECT 1 FROM refunds r2 WHERE r2.idempotency_key = refunds.idempotency_key AND r2.status = \'Succeeded\');',
            '',
            "UPDATE refunds SET status = 'Cancelled', cancel_reason = 'duplicate-retry', updated_at = now()",
            " WHERE status = 'Pending' AND gateway_reference IS NULL",
            "   AND created_at < now() - interval '1 hour'",
            '   AND EXISTS (SELECT 1 FROM refunds r2 WHERE r2.idempotency_key = refunds.idempotency_key AND r2.status = \'Succeeded\');',
            '-- expected: 12 rows',
          ].join('\n'),
          rollback: "UPDATE refunds SET status = 'Pending', cancel_reason = NULL WHERE cancel_reason = 'duplicate-retry';",
          notes: 'Run after the code fix is deployed, otherwise new duplicates keep appearing.',
        },
        codeFix: {
          repository: slug('payments-api'),
          files: ['src/Payments.Api/Refunds/RefundsController.cs', 'src/Payments.Api/Refunds/RefundUseCases.cs', 'tests/Payments.Api.Tests/Refunds/GivenRefundUseCases.cs'],
          description: 'Return the existing refund for a known idempotency key, and translate `23505` on `ix_refunds_idempotency_key` into the same response.',
          patch: [
            '--- a/src/Payments.Api/Refunds/RefundUseCases.cs',
            '+++ b/src/Payments.Api/Refunds/RefundUseCases.cs',
            '@@ public async Task<RefundDto> Create(CreateRefundCommand command)',
            '+        var existing = await this._querier.FindByIdempotencyKey(command.IdempotencyKey);',
            '+        if (existing is not null)',
            '+        {',
            '+            return existing;',
            '+        }',
            '         var refund = Refund.Partial(command.PaymentId, command.Amount, command.IdempotencyKey);',
            '         this._db.Refunds.Add(refund);',
            '-        await this._db.SaveChangesAsync();',
            '+        try',
            '+        {',
            '+            await this._db.SaveChangesAsync();',
            '+        }',
            '+        catch (DbUpdateException e) when (e.InnerException is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation })',
            '+        {',
            '+            return await this._querier.GetByIdempotencyKey(command.IdempotencyKey);',
            '+        }',
          ].join('\n'),
        },
        links: [ddLogsUrl('service:payments-api env:prd "ix_refunds_idempotency_key"'), wiUrl(TASKS.refundApi.id), `${DATADOG_URL}/incidents/2193`],
      };
    case 'templates':
      return {
        id: 'f-invoice-template',
        title: 'Invoice PDFs fail for regional locales (template "invoice.fr-CA" not found)',
        service: 'invoice-worker',
        env: 'prd',
        severity: 'high',
        category: 'error',
        occurrences: n(287),
        firstSeen: utc(h(9)),
        lastSeen: utc(h(0.1)),
        description: `${n(287)} \`InvoicePdfRenderException\` since the deploy of **invoice-worker 3.8.0**. Customers with a regional locale (fr-CA, es-MX, pt-BR) do not receive their invoice e-mail.`,
        logs: [
          log(h(0.1), 'invoice-worker', 'prd', 'error', 'InvoicePdfRenderException: Template "invoice.fr-CA" not found in /app/templates (InvoiceId=INV-2024-118802)', `${to}-t1`),
          log(h(2.5), 'invoice-worker', 'prd', 'error', 'InvoicePdfRenderException: Template "invoice.es-MX" not found in /app/templates (InvoiceId=INV-2024-118790)', `${to}-t2`),
          log(h(8.9), 'invoice-worker', 'prd', 'warn', 'Message InvoiceRequested moved to invoice.render_error after 5 retries (InvoiceId=INV-2024-118734)', `${to}-t3`),
        ],
        evidence: [
          'datadog: service:invoice-worker env:prd status:error -> 287 logs (baseline 4)',
          'deploy: invoice-worker 3.8.0 at ' + utc(h(9.05)),
          `${MCP_NAMES.db('prd')}: invoices in PdfFailed since the deploy -> fr-CA 41, es-MX 4, pt-BR 2`,
          `github: ${slug('invoice-worker')} a41c9e2 "AB#${TASKS.invoiceLang.id} Pick the PDF template from the customer locale"`,
        ],
        rootCause: `\`TemplateResolver.Resolve\` builds the key from \`culture.Name\` (\`fr-CA\`) since commit \`a41c9e2\` (AB#${TASKS.invoiceLang.id}), but only language templates exist (\`invoice.fr\`, \`invoice.es\`, \`invoice.pt\`) and there is no fallback.`,
        dataAnalysis: '**47 invoices** are in `PdfFailed` (fr-CA 41, es-MX 4, pt-BR 2), all created after the deploy. None was sent; amounts total 18,442.10 CAD equivalent.',
        fixType: 'code',
        proposedFix: 'Fall back from the regional template to the language template, then to English. After the deploy, re-queue the failed invoices.',
        dataFixScript: {
          server: MCP_NAMES.db('prd'),
          database: 'billing',
          script: [
            '-- preview',
            "SELECT id, customer_id, status, retry_count FROM invoices WHERE status = 'PdfFailed' AND created_at >= '" + iso(h(9.1)).slice(0, 19) + "+00';",
            '',
            "UPDATE invoices SET status = 'Queued', retry_count = 0, updated_at = now()",
            " WHERE status = 'PdfFailed' AND created_at >= '" + iso(h(9.1)).slice(0, 19) + "+00';",
            '-- expected: 47 rows',
          ].join('\n'),
          rollback: "-- Re-queued invoices are sent by the worker; there is no rollback once they are e-mailed.",
          notes: 'Only after invoice-worker 3.8.1 is in prd.',
        },
        codeFix: {
          repository: slug('invoice-worker'),
          files: ['src/InvoiceWorker/Rendering/TemplateResolver.cs', 'tests/InvoiceWorker.Tests/Rendering/GivenTemplateResolver.cs'],
          description: 'Try `name.culture`, then `name.language`, then `name.en` before throwing.',
          patch: [
            '--- a/src/InvoiceWorker/Rendering/TemplateResolver.cs',
            '+++ b/src/InvoiceWorker/Rendering/TemplateResolver.cs',
            '@@ public Template Resolve(string name, CultureInfo culture)',
            '-    var key = $"{name}.{culture.Name}";',
            '-    return this._templates.TryGetValue(key, out var t)',
            '-        ? t',
            '-        : throw new InvoicePdfRenderException($"Template \\"{key}\\" not found in {this._root}");',
            '+    foreach (var key in new[] { $"{name}.{culture.Name}", $"{name}.{culture.TwoLetterISOLanguageName}", $"{name}.{DefaultLanguage}" })',
            '+    {',
            '+        if (this._templates.TryGetValue(key, out var template))',
            '+        {',
            '+            return template;',
            '+        }',
            '+    }',
            '+    throw new InvoicePdfRenderException($"No template for {name} ({culture.Name}) in {this._root}");',
          ].join('\n'),
        },
        links: [ddLogsUrl('service:invoice-worker env:prd status:error'), wiUrl(STORIES.invoices.id), `https://github.com/${slug('invoice-worker')}/commit/a41c9e2`],
      };
    case 'statement':
      return {
        id: 'f-statement-latency',
        title: 'Customer statement p95 at 2.4 s (sequential scan on ledger_entries)',
        service: 'billing-bff',
        env: 'prd',
        severity: 'high',
        category: 'performance',
        occurrences: n(1942),
        firstSeen: utc(h(30)),
        lastSeen: utc(h(0.2)),
        description: '`GET /customers/{id}/statement` p95 went from **410 ms to 2.41 s**. The slow part is `payments-api` `GET /customers/{id}/balance`, which scans `ledger_entries`.',
        logs: [log(h(0.2), 'billing-bff', 'prd', 'warn', 'Slow request GET /customers/CUS-40912/statement took 2614 ms (payments-api 2391 ms)', `${to}-s1`)],
        evidence: [
          'apm: billing-bff GET /customers/{id}/statement p95 2.41 s (baseline 410 ms)',
          'apm: payments-api postgres.query SELECT ... FROM ledger_entries WHERE customer_id = $1 ORDER BY booked_at -> 1.92 s avg',
          `${MCP_NAMES.db('prd')}: EXPLAIN -> Seq Scan on ledger_entries (rows=18428)`,
        ],
        rootCause: 'Migration `20241119_ledger_entries_partition.sql` re-created `ledger_entries` as a partitioned table without the composite index `ix_ledger_customer_booked`.',
        fixType: 'code',
        proposedFix: 'Add a migration that re-creates the index concurrently on every partition.',
        codeFix: {
          repository: slug('payments-api'),
          files: ['migrations/20241125_ledger_customer_booked_index.sql'],
          description: 'New migration: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_ledger_customer_booked ON ledger_entries (customer_id, booked_at DESC);`',
          patch: '+++ b/migrations/20241125_ledger_customer_booked_index.sql\n+CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_ledger_customer_booked\n+    ON ledger_entries (customer_id, booked_at DESC);',
        },
        links: [`${DATADOG_URL}/apm/resource/billing-bff/aspnet_core.request/get-customers-id-statement?env=prd`],
      };
    case 'oom':
      return {
        id: 'f-invoice-oom',
        title: 'invoice-worker restarts with OOMKilled during month-end batch',
        service: 'invoice-worker',
        env: 'stg',
        severity: 'medium',
        category: 'infrastructure',
        occurrences: n(7),
        firstSeen: utc(h(14)),
        lastSeen: utc(h(4)),
        description: `${n(7)} container restarts (\`OOMKilled\`) on \`invoice-worker\` in stg while rendering the month-end batch. Memory peaks at 509 MiB for a 512 MiB limit.`,
        logs: [log(h(4), 'invoice-worker', 'stg', 'error', 'Container invoice-worker-7d9c6b5f4-x2lqv terminated: OOMKilled (exit code 137)', `${to}-o1`)],
        evidence: ['metrics: kubernetes.memory.usage peak 509 MiB / limit 512 MiB', 'kubernetes.containers.restarts +7', 'QuestPDF keeps every page image of a 400-line invoice in memory'],
        rootCause: 'The memory limit was sized before multi-page invoices; the batch renders 8 invoices in parallel.',
        fixType: 'infra',
        proposedFix: 'Raise the limit to 1 GiB and lower `Rendering:MaxParallelism` from 8 to 4.',
        codeFix: {
          repository: slug('gitops-config'),
          files: ['charts/invoice-worker/values-stg.yaml', 'charts/invoice-worker/values-prd.yaml'],
          description: 'Set `resources.limits.memory: 1Gi`, `requests.memory: 640Mi` and `env.Rendering__MaxParallelism: "4"`.',
          patch: '--- a/charts/invoice-worker/values-stg.yaml\n+++ b/charts/invoice-worker/values-stg.yaml\n   limits:\n-    memory: 512Mi\n+    memory: 1Gi\n   requests:\n-    memory: 384Mi\n+    memory: 640Mi',
        },
        links: [`${DATADOG_URL}/containers?query=kube_deployment:invoice-worker env:stg`],
      };
    case 'webhooks':
      return {
        id: 'f-webhooks-stuck',
        title: '37 webhook deliveries stuck in Retrying for more than 24 h',
        service: 'payments-api',
        env: 'prd',
        severity: 'medium',
        category: 'data',
        occurrences: 37,
        firstSeen: utc(h(52)),
        lastSeen: utc(h(1)),
        description: `Deliveries to two merchant endpoints answer **410 Gone** and are retried forever (AB#${STORIES.retries.id} is not finished).`,
        logs: [log(h(1), 'payments-api', 'prd', 'warn', 'Webhook delivery WHD-559120 to https://hooks.merchant-a.contoso.example/pay returned 410, retry 41 scheduled', `${to}-w1`)],
        evidence: [`${MCP_NAMES.db('prd')}: SELECT count(*) FROM webhook_deliveries WHERE status = 'Retrying' AND created_at < now() - interval '24 hours' -> 37`],
        dataAnalysis: 'All 37 rows target 2 endpoints that were decommissioned by the merchants; retry_count is between 38 and 112.',
        fixType: 'data',
        proposedFix: `Mark them Failed now; AB#${TASKS.retryPolicy.id} stops retries on 410 for the future.`,
        dataFixScript: {
          server: MCP_NAMES.db('prd'),
          database: 'payments',
          script: "SELECT id, endpoint_url, retry_count FROM webhook_deliveries WHERE status = 'Retrying' AND last_status_code = 410 AND created_at < now() - interval '24 hours';\n\nUPDATE webhook_deliveries SET status = 'Failed', failed_reason = 'endpoint-gone', updated_at = now()\n WHERE status = 'Retrying' AND last_status_code = 410 AND created_at < now() - interval '24 hours';",
          rollback: "UPDATE webhook_deliveries SET status = 'Retrying', failed_reason = NULL WHERE failed_reason = 'endpoint-gone';",
        },
        links: [wiUrl(STORIES.retries.id)],
      };
    case 'resize':
      return {
        id: 'f-portal-resize',
        title: 'Noisy "ResizeObserver loop completed with undelivered notifications" in the portal',
        service: 'customer-portal',
        env: 'stg',
        severity: 'low',
        category: 'error',
        occurrences: n(1204),
        description: 'Browser-only warning from the refund dialog chart; no user impact but it hides real RUM errors.',
        evidence: ['rum: @error.message:"ResizeObserver loop*" -> 1,204 events'],
        fixType: 'code',
        proposedFix: 'Debounce the chart resize and filter the message in the RUM `beforeSend`.',
        codeFix: { repository: slug('customer-portal'), files: ['src/observability/rum.ts'], description: 'Ignore `ResizeObserver loop` errors in `beforeSend`.' },
        links: [],
      };
    case 'refit':
      return {
        id: 'f-bff-refit',
        title: 'Refit deprecation warnings at startup',
        service: 'billing-bff',
        env: 'prd',
        severity: 'info',
        category: 'error',
        occurrences: 6,
        description: '`RefitSettings.ContentSerializer` default changes in Refit 8; the Dependabot PR #99 will surface it.',
        evidence: ['datadog: service:billing-bff env:prd status:warn "Refit" -> 6 logs (one per pod start)'],
        fixType: 'none',
        links: [prUrl('billing-bff', 99)],
      };
  }
}

// ---------- security ----------

const semverJump = (from: string, to: string): DependabotPr['updateType'] => {
  const [a, b] = [from, to].map((v) => v.split('.').map(Number));
  return a[0] !== b[0] ? 'major' : a[1] !== b[1] ? 'minor' : 'patch';
};

const dependabot = (): DependabotPr[] =>
  DEPENDABOT_PRS.map((p) => ({
    service: SERVICES.includes(p.repo) ? p.repo : undefined,
    repository: slug(p.repo),
    number: p.number,
    title: `${p.taskId ? `AB#${p.taskId} ` : ''}Bump ${p.package} from ${p.from} to ${p.to}`,
    url: prUrl(p.repo, p.number),
    package: p.package,
    fromVersion: p.from,
    toVersion: p.to,
    updateType: semverJump(p.from, p.to),
    security: p.security,
    checks: p.checks,
    mergeable: p.mergeable,
    review: p.review,
    ready: p.checks === 'passing' && p.mergeable === 'clean',
    createdAt: iso(Date.now() - p.ageDays * DAY),
    ageDays: p.ageDays,
    notes: p.notes,
  }));

const snykIssue = (id: string, title: string, severity: 'critical' | 'high', pkg: string, version: string, fixedIn: string, cvss: number, extra: { pr?: number; maturity?: string } = {}) => ({
  id,
  title,
  severity,
  package: pkg,
  version,
  fixedIn,
  fixable: true,
  type: 'vuln',
  exploitMaturity: extra.maturity ?? 'No Known Exploit',
  cvss,
  url: `${SNYK_URL}/vuln/${id}`,
  dependabotPr: extra.pr,
});

const vulnerabilities = (tested: number): VulnerabilityProject[] => [
  {
    service: 'payments-api',
    repository: slug('payments-api'),
    project: 'contoso-dev/payments-api:src/Payments.Api/Payments.Api.csproj',
    projectUrl: `${SNYK_URL}/project/5f1c2a9e`,
    lastTested: iso(tested),
    critical: 0,
    high: 1,
    medium: 3,
    low: 2,
    issues: [snykIssue('SNYK-DOTNET-SYSTEMTEXTJSON-7433719', 'Denial of Service (DoS) on deeply nested JSON', 'high', 'System.Text.Json', '8.0.4', '8.0.5', 7.5, { pr: 409 })],
  },
  {
    service: 'invoice-worker',
    repository: slug('invoice-worker'),
    project: 'contoso-dev/invoice-worker:src/InvoiceWorker/InvoiceWorker.csproj',
    projectUrl: `${SNYK_URL}/project/a83d0b17`,
    lastTested: iso(tested),
    critical: 1,
    high: 1,
    medium: 2,
    low: 0,
    issues: [
      snykIssue('SNYK-DOTNET-SIXLABORSIMAGESHARP-7577910', 'Out-of-bounds Write when decoding a crafted GIF', 'critical', 'SixLabors.ImageSharp', '3.1.3', '3.1.5', 9.8, { maturity: 'Proof of Concept' }),
      snykIssue('SNYK-DOTNET-AZUREIDENTITY-6837443', 'Elevation of Privilege', 'high', 'Azure.Identity', '1.10.4', '1.11.4', 7.7),
    ],
  },
  {
    service: 'billing-bff',
    repository: slug('billing-bff'),
    project: 'contoso-dev/billing-bff:src/Billing.Bff/Billing.Bff.csproj',
    projectUrl: `${SNYK_URL}/project/0c44e7d2`,
    lastTested: iso(tested),
    critical: 0,
    high: 0,
    medium: 2,
    low: 1,
    issues: [],
  },
  {
    service: 'customer-portal',
    repository: slug('customer-portal'),
    project: 'contoso-dev/customer-portal:package.json',
    projectUrl: `${SNYK_URL}/project/9be1f530`,
    lastTested: iso(tested),
    critical: 0,
    high: 2,
    medium: 4,
    low: 3,
    issues: [
      snykIssue('SNYK-JS-VITE-8022916', 'Improper Access Control (dev server file read)', 'high', 'vite', '5.4.2', '5.4.11', 7.5, { pr: 233 }),
      snykIssue('SNYK-JS-CROSSSPAWN-8303230', 'Regular Expression Denial of Service (ReDoS)', 'high', 'cross-spawn', '7.0.3', '7.0.5', 7.5),
    ],
  },
];

const SECURITY_SUMMARY = [
  '**Needs action**',
  '- **Merge** payments-api#412, payments-api#409 (security), invoice-worker#186 and customer-portal#233 (security): checks passing, no conflicts.',
  '- **Critical, no fix PR**: `SixLabors.ImageSharp` 3.1.3 in invoice-worker (out-of-bounds write, PoC exploit); upgrade to 3.1.5.',
  '- **Failing Dependabot PRs**: payments-api#401 (MassTransit 8.3 API change), billing-bff#97 (Microsoft.Identity.Web major), customer-portal#230 (react-router 7).',
  '- invoice-worker#188 (QuestPDF) has conflicts with the locale template change.',
].join('\n');

// ---------- reports ----------

interface Variant {
  keys: FindingKey[];
  scale: number;
  overall: Report['overallStatus'];
  summary: string;
  incidents: Report['incidents'];
  fixed?: Partial<Record<FindingKey, string>>;
}

const BASE_ERRORS: Record<string, Record<string, number>> = {
  'payments-api': { stg: 14, prd: 41 },
  'invoice-worker': { stg: 9, prd: 12 },
  'billing-bff': { stg: 6, prd: 18 },
  'customer-portal': { stg: 3, prd: 7 },
};
const BASE_P95: Record<string, number> = { 'payments-api': 182, 'invoice-worker': 1340, 'billing-bff': 360, 'customer-portal': 95 };

function buildReport(v: Variant, to: number): Report {
  const findings = v.keys.map((k) => ({ ...makeFinding(k, to, v.scale), fixRunId: v.fixed?.[k] }));
  const rank = ['critical', 'high', 'medium', 'low', 'info'];
  const services = SERVICES.flatMap((service) =>
    ENVS.map((env) => {
      const own = findings.filter((f) => f.service === service && f.env === env);
      const worst = own.map((f) => rank.indexOf(f.severity)).sort()[0];
      const extra = own.reduce((n, f) => n + (f.category === 'error' || f.category === 'data' ? (f.occurrences ?? 0) : 0), 0);
      const errors = BASE_ERRORS[service][env] + Math.min(extra, 2000);
      const slow = own.some((f) => f.category === 'performance');
      const p95 = Math.round(BASE_P95[service] * (env === 'stg' ? 0.9 : 1) * (slow ? 6.7 : 1));
      return {
        service,
        env,
        status: worst === undefined || worst >= 3 ? 'ok' : worst <= 1 ? 'error' : 'warning',
        errorCount: errors,
        errorChange: extra > 0 ? `+${Math.round((extra / BASE_ERRORS[service][env]) * 100)}%` : `${Math.round((rng(service + env + to)() - 0.5) * 20)}%`,
        p95LatencyMs: p95,
        latencyChange: slow ? '+488%' : `${Math.round((rng(env + service + to)() - 0.5) * 12)}%`,
        notes: own.length ? own.map((f) => f.title.split(' (')[0]).join('; ') : undefined,
      };
    }),
  );
  const performance: Report['performance'] = [];
  if (v.keys.includes('statement')) {
    performance.push(
      { service: 'billing-bff', env: 'prd', metric: 'p95 GET /customers/{id}/statement', current: '2.41 s', baseline: '410 ms', change: '+488%', notes: 'waits on payments-api balance' },
      { service: 'payments-api', env: 'prd', metric: 'p95 GET /customers/{id}/balance', current: '1.98 s', baseline: '22 ms', change: '+8900%', host: 'aks-prd-pool2-31270945-vmss00000c', notes: 'Seq scan on ledger_entries' },
    );
  }
  if (v.keys.includes('oom')) {
    performance.push({ service: 'invoice-worker', env: 'stg', metric: 'memory peak', current: '509 MiB', baseline: '310 MiB', change: '+64%', host: 'aks-stg-pool1-18830214-vmss000003', notes: '7 OOMKilled restarts' });
  }
  if (v.keys.includes('templates')) {
    performance.push({ service: 'invoice-worker', env: 'prd', metric: 'RabbitMQ invoice.render_error depth', current: '47', baseline: '0', change: 'new', notes: 'failed PDF renders' });
  }
  return {
    overallStatus: v.overall,
    summary: v.summary,
    services,
    findings,
    performance,
    incidents: v.incidents,
    recommendations: [
      'Add a Datadog monitor on POST /refunds error rate > 1% (prd) paging the Payments Squad.',
      'Add a contract test for every template locale used by customers before deploying invoice-worker.',
      'Gate migrations that drop indexes behind a review checklist; compare EXPLAIN plans in stg with prd-sized data.',
      'Merge the four ready Dependabot PRs and upgrade SixLabors.ImageSharp (critical).',
    ].slice(0, v.overall === 'healthy' ? 1 : 4),
    repositories: SERVICES.map((service) => ({ service, repository: slug(service) })),
    dependabot: dependabot(),
    vulnerabilities: vulnerabilities(to - 2 * HOUR),
    securitySummary: SECURITY_SUMMARY,
  };
}

const LATEST_SUMMARY = [
  '**Incident in prd**: retried partial refunds fail with 500 on `payments-api` (89 errors, 23 customers, INC-2193 active).',
  '',
  '- **invoice-worker 3.8.0** stopped rendering PDFs for regional locales: **47 invoices** not sent (fr-CA mostly).',
  '- **billing-bff** customer statement is 6x slower since the ledger partition migration (missing index).',
  '- stg: invoice-worker OOMKilled 7 times during the month-end batch.',
  '- Security: 1 critical vulnerability without a fix PR (ImageSharp), 4 Dependabot PRs ready to merge.',
  '',
  'Everything else is within the baseline. Two code fixes and one data fix are proposed below.',
].join('\n');

const VARIANTS: Variant[] = [
  {
    keys: ['refunds', 'templates', 'statement', 'oom', 'webhooks', 'resize', 'refit'],
    scale: 1,
    overall: 'incident',
    summary: LATEST_SUMMARY,
    incidents: [
      { id: 'INC-2193', title: 'Partial refunds return 500 when retried', severity: 'critical', status: 'active', url: `${DATADOG_URL}/incidents/2193` },
      { id: 'INC-2190', title: 'Invoice e-mails delayed for Canadian customers', severity: 'high', status: 'stable', url: `${DATADOG_URL}/incidents/2190` },
    ],
  },
  {
    keys: ['templates', 'statement', 'oom', 'webhooks', 'resize'],
    scale: 0.35,
    overall: 'degraded',
    summary: '**Degraded**: invoice-worker 3.8.0 (deployed last night) fails to render PDFs for regional locales, billing-bff statement latency is up 5x in prd. A fix was delegated to Copilot for the templates.',
    incidents: [{ id: 'INC-2190', title: 'Invoice e-mails delayed for Canadian customers', severity: 'high', status: 'active', url: `${DATADOG_URL}/incidents/2190` }],
  },
  {
    keys: ['statement', 'oom', 'resize'],
    scale: 0.8,
    overall: 'degraded',
    summary: '**Degraded**: billing-bff customer statement p95 went from 410 ms to 2.4 s after the ledger partition migration. invoice-worker restarts in stg during the batch.',
    incidents: [],
  },
  {
    keys: ['resize', 'refit'],
    scale: 0.6,
    overall: 'healthy',
    summary: '**Healthy**: all services within baseline in stg and prd. Only browser noise in the portal and a Refit startup warning.',
    incidents: [{ id: 'INC-2181', title: 'Card gateway latency (vendor side)', severity: 'medium', status: 'resolved', url: `${DATADOG_URL}/incidents/2181` }],
  },
  {
    keys: ['oom', 'resize', 'refit'],
    scale: 0.5,
    overall: 'degraded',
    summary: '**Degraded (stg only)**: invoice-worker memory close to its limit; prd healthy.',
    incidents: [],
  },
];

const records: ReportRecord[] = [];
let runningRecord: { id: string; runId?: string } | undefined;

const monitoringTitle = (rec: { windowFrom: string; windowTo: string }): string => `Monitoring ${rec.windowFrom.slice(0, 10)} to ${rec.windowTo.slice(0, 10)}`;

const msg = {
  user: (text: string): Omit<ChatMessage, 'ts'> => ({ role: 'user', text }),
  agent: (text: string): Omit<ChatMessage, 'ts'> => ({ role: 'agent', text }),
  tool: (title: string, category: string, detail: string, output: string): Omit<ChatMessage, 'ts'> => ({
    role: 'tool',
    text: '',
    tool: { id: newId('tool'), title, category, status: 'completed', detail, output, startedAt: Date.now() },
  }),
};

function seedMonitoringRun(rec: ReportRecord, status: string): RunSnapshot {
  return seedRun({
    kind: 'monitoring',
    title: monitoringTitle(rec),
    status,
    at: rec.createdAt + 14 * MINUTE,
    meta: { servers: [MCP_NAMES.datadog, MCP_NAMES.github, MCP_NAMES.snyk, MCP_NAMES.db('stg'), MCP_NAMES.db('prd')], error: rec.error, outcome: rec.report ? `${rec.report.overallStatus}, ${rec.report.findings.length} findings` : undefined },
    transcript: [
      msg.user(`Daily monitoring of ${config.services.join(', ')} in ${config.envs.join(', ')} from ${rec.windowFrom} to ${rec.windowTo}.`),
      msg.tool('datadog-analyze_datadog_logs', 'datadog', `service:(${config.services.join(' OR ')}) env:(stg OR prd) status:error`, rec.error ? '401 Unauthorized' : 'grouped into 9 patterns'),
      ...(rec.report
        ? [
            msg.tool('datadog-aggregate_spans', 'datadog', 'p95, p99, error rate by service,env vs baseline', '8 service/env pairs'),
            msg.tool('github-search_code', 'github', `org:${GITHUB_ORG} InvoicePdfRenderException`, `${slug('invoice-worker')} src/InvoiceWorker/Rendering/TemplateResolver.cs`),
            msg.tool('orchestrator-submit_report', 'tool', `${rec.report.findings.length} findings`, 'Report saved'),
            msg.agent(`Report submitted: **${rec.report.overallStatus}**, ${rec.report.findings.length} findings.`),
          ]
        : [msg.agent(rec.error ?? 'Failed.')]),
    ],
  });
}

function seedFixRun(f: Finding, at: number, prNumber: number, merged: boolean): RunSnapshot {
  const repo = f.codeFix!.repository.split('/')[1];
  return seedRun({
    kind: 'fix',
    title: `Fix: ${f.title}`,
    status: 'done',
    at,
    meta: { repo, branch: `fix/${f.id}`, prUrl: prUrl(repo, prNumber), outcome: merged ? 'PR merged' : 'PR opened', servers: [MCP_NAMES.github] },
    transcript: [
      msg.user(`Fix the monitoring finding "${f.title}" in ${f.codeFix!.repository} and open a pull request.`),
      msg.tool('view', 'file', f.codeFix!.files[0], 'read 84 lines'),
      msg.tool('edit', 'file', f.codeFix!.files.join(', '), `${f.codeFix!.files.length} files changed`),
      msg.tool('dotnet test', 'shell', 'dotnet test --no-restore', 'Passed!  - Failed: 0, Passed: 214, Skipped: 0'),
      msg.tool('github-create_pull_request', 'github', `fix/${f.id}`, prUrl(repo, prNumber)),
      msg.agent(`Pull request [${repo}#${prNumber}](${prUrl(repo, prNumber)}) is open with the fix and a regression test.`),
    ],
  });
}

function seedReports(): void {
  const wins = windows(6);
  wins.forEach((w, i) => {
    const createdAt = w.to + 30 * MINUTE + (i % 2) * 2 * MINUTE;
    const base: ReportRecord = {
      id: `mon-${new Date(w.to).toISOString().slice(0, 10)}`,
      createdAt,
      status: 'done',
      trigger: i === 2 ? 'manual' : 'schedule',
      windowFrom: iso(w.from),
      windowTo: iso(w.to),
      config: { ...config },
      issues: [],
    };
    if (i === 4) {
      base.status = 'failed';
      base.error = 'Datadog MCP server returned 401 Unauthorized: the OAuth token expired. Sign in again on the MCP servers page.';
      base.runId = seedMonitoringRun(base, 'failed').id;
    } else {
      const variant = VARIANTS[i > 4 ? 4 : i];
      base.report = buildReport(variant, w.to);
      if (i === 3) {
        base.issues = [{ server: MCP_NAMES.db('stg'), state: 'error', error: 'Connection timed out after 30 s (Azure sign-in expired)', action: 'azure-signin', blocking: false }];
      }
      base.runId = seedMonitoringRun(base, 'done').id;
    }
    records.push(base);
  });
  const latest = records[0].report!;
  const oom = latest.findings.find((f) => f.id === 'f-invoice-oom')!;
  oom.fixRunId = seedFixRun(oom, records[0].createdAt + 40 * MINUTE, 58, false).id;
  const previous = records[1].report?.findings.find((f) => f.id === 'f-invoice-template');
  if (previous) {
    previous.fixRunId = seedFixRun(previous, records[1].createdAt + 25 * MINUTE, 196, false).id;
  }
}
seedReports();

function summary(r: ReportRecord): Summary {
  const { report, ...rest } = r;
  return {
    ...rest,
    overallStatus: report?.overallStatus,
    findingCount: report?.findings.length,
    highCount: report?.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
    readyPrs: report?.dependabot?.filter((p) => p.ready).length,
    criticalVulns: report?.vulnerabilities?.reduce((n, v) => n + v.critical, 0),
    highVulns: report?.vulnerabilities?.reduce((n, v) => n + v.high, 0),
  };
}

const need = (id: string): ReportRecord => {
  const r = records.find((x) => x.id === id);
  if (!r) {
    throw new DemoHttpError(404, 'Report not found');
  }
  return r;
};

const touch = (id: string): void => emit('monitoring', { id });

function nextRunAt(): number | null {
  const s = config.schedule;
  if (!config.enabled || s.type === 'manual') {
    return null;
  }
  if (s.type === 'interval') {
    return (records.find((r) => r.trigger === 'schedule')?.createdAt ?? Date.now()) + s.hours * HOUR;
  }
  const [hh, mm] = s.time.split(':').map(Number);
  const d = new Date();
  d.setHours(hh, mm, 0, 0);
  for (let i = 0; i < 8 && (d.getTime() <= Date.now() || !s.weekdays.includes(d.getDay())); i++) {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

// ---------- live run ----------

function monitoringScript(rec: ReportRecord): Step[] {
  const services = rec.config.services;
  const total = 7;
  const cidLive = cid(`${rec.id}-live`);
  return [
    { system: `Servers: ${[MCP_NAMES.datadog, MCP_NAMES.github, MCP_NAMES.snyk, ...rec.config.envs.map(MCP_NAMES.db)].join(', ')}` },
    { progress: 'Errors per service and environment', done: 1, total },
    { tool: 'datadog-load_datadog_skill', category: 'datadog', detail: 'datadog/ddsql', ms: 600, output: 'skill loaded' },
    {
      tool: 'datadog-analyze_datadog_logs',
      category: 'datadog',
      detail: `service:(${services.join(' OR ')}) env:(${rec.config.envs.join(' OR ')}) status:error | ${rec.windowFrom} .. ${rec.windowTo}`,
      ms: 2200,
      output: 'service          env  errors  baseline\npayments-api     prd     130        41\ninvoice-worker   prd     299        12\nbilling-bff      prd      24        18\ncustomer-portal  stg    1207         3\n...9 patterns',
    },
    { tool: 'datadog-search_datadog_incidents', category: 'datadog', detail: 'state:(active OR stable) services', ms: 800, output: 'INC-2193 Partial refunds return 500 when retried (critical, active)\nINC-2190 Invoice e-mails delayed for Canadian customers (high, stable)' },
    { progress: 'Performance versus the baseline', done: 2, total },
    { tool: 'datadog-aggregate_spans', category: 'datadog', detail: 'p95, p99 by service, env, resource_name vs baseline', ms: 1800, output: 'billing-bff prd GET /customers/{id}/statement p95 2.41 s (+488%)\npayments-api prd GET /customers/{id}/balance p95 1.98 s' },
    { tool: 'datadog-get_datadog_metric', category: 'datadog', detail: 'kubernetes.memory.usage by kube_deployment, env', ms: 900, output: 'invoice-worker stg peak 509 MiB / limit 512 MiB, 7 restarts' },
    { progress: 'Data anomalies', done: 3, total },
    { tool: `${MCP_NAMES.db('prd')}-query_data`, category: 'database', detail: "SELECT status, count(*) FROM invoices WHERE created_at > now() - interval '1 day' GROUP BY status", ms: 1100, output: ' status    | count\n Sent      | 3112\n PdfFailed |   47\n Queued    |    9' },
    { tool: `${MCP_NAMES.db('prd')}-query_data`, category: 'database', detail: "SELECT count(*) FROM refunds WHERE status = 'Pending' AND gateway_reference IS NULL", ms: 900, output: ' count\n    12' },
    { progress: 'Reading the code', done: 4, total },
    { tool: 'github-search_code', category: 'github', detail: `org:${GITHUB_ORG} ix_refunds_idempotency_key`, ms: 900, output: `${slug('payments-api')} src/Payments.Api/Refunds/RefundUseCases.cs` },
    { tool: 'github-get_file_contents', category: 'github', detail: `${slug('invoice-worker')} src/InvoiceWorker/Rendering/TemplateResolver.cs`, ms: 800, output: 'var key = $"{name}.{culture.Name}"; ...' },
    { progress: 'Proposing fixes', done: 5, total },
    { think: `Correlation ${cidLive} confirms the refund retry path; both code fixes are small and testable. Data fixes stay suggestions.` },
    { progress: 'Dependabot and Snyk', done: 6, total },
    { tool: 'github-search_pull_requests', category: 'github', detail: `is:pr is:open author:app/dependabot org:${GITHUB_ORG}`, ms: 1100, output: `${DEPENDABOT_PRS.length} open pull requests` },
    { tool: `${MCP_NAMES.snyk}-repo_vulnerabilities`, category: 'tool', detail: 'min_severity: medium', ms: 1200, output: '4 projects: 1 critical, 4 high' },
    { progress: 'Submitting the report', done: 7, total },
    { tool: 'orchestrator-submit_report', category: 'tool', detail: 'overallStatus: incident, 7 findings', ms: 700, output: 'Report saved' },
    {
      run: () => {
        rec.report = buildReport(VARIANTS[0], new Date(rec.windowTo).getTime());
        rec.status = 'done';
        runningRecord = undefined;
        touch(rec.id);
      },
    },
    { say: 'Report submitted: **incident** in prd (partial refunds), 7 findings, 2 code fixes ready to delegate.' },
  ];
}

async function launch(rec: ReportRecord): Promise<void> {
  runningRecord = { id: rec.id };
  await sleep(2500);
  if (rec.status !== 'checking') {
    return;
  }
  const run = startRun({ kind: 'monitoring', title: monitoringTitle(rec), meta: { servers: [MCP_NAMES.datadog, MCP_NAMES.github, MCP_NAMES.snyk, ...rec.config.envs.map(MCP_NAMES.db)] }, script: monitoringScript(rec), endStatus: 'done' });
  rec.status = 'running';
  rec.runId = run.id;
  runningRecord = { id: rec.id, runId: run.id };
  touch(rec.id);
}

let prCounter = 430;

function fixScript(rec: ReportRecord, f: Finding, repoName: string, getRunId: () => string): Step[] {
  const files = f.codeFix?.files ?? ['src/Program.cs'];
  const branch = `fix/${f.id}`;
  const number = prCounter++;
  const url = prUrl(repoName, number);
  return [
    { system: `Repository ${slug(repoName)}, branch ${branch}` },
    { status: 'coding', activity: 'Reading the code' },
    { tool: 'git clone', category: 'shell', detail: `git clone https://github.com/${slug(repoName)}.git && git checkout -b ${branch}`, ms: 1200, output: "Cloning into 'repo'...\nSwitched to a new branch '" + branch + "'" },
    { console: `$ git checkout -b ${branch}\nSwitched to a new branch '${branch}'` },
    { think: `Finding: ${f.title}. Root cause: ${(f.rootCause ?? f.description).slice(0, 200)}` },
    ...files.map((file): Step => ({ tool: 'view', category: 'file', detail: file, ms: 500, output: `read ${40 + file.length} lines` })),
    { say: `Applying the proposed fix: ${f.codeFix?.description ?? f.proposedFix ?? 'see the finding'}` },
    ...files.map((file): Step => ({ tool: 'edit', category: 'file', detail: file, ms: 700, output: '+14 -4' })),
    { status: 'testing', activity: 'Running the tests' },
    { console: '$ dotnet test --no-restore\n  Determining projects to restore...\n  Build succeeded.\nPassed!  - Failed: 0, Passed: 217, Skipped: 0, Total: 217' },
    { tool: 'dotnet test', category: 'shell', detail: 'dotnet test --no-restore', ms: 2400, output: 'Passed!  - Failed: 0, Passed: 217, Skipped: 0, Total: 217 (3 new)' },
    { status: 'publishing', activity: 'Opening the pull request' },
    { tool: 'git push', category: 'shell', detail: `git push -u origin ${branch}`, ms: 900, output: `To https://github.com/${slug(repoName)}.git\n * [new branch] ${branch} -> ${branch}` },
    { tool: 'github-create_pull_request', category: 'github', detail: `fix: ${f.title.slice(0, 60)}`, ms: 1100, output: url },
    { meta: { prUrl: url, outcome: 'PR opened' } },
    {
      run: () => {
        touch(rec.id);
        notify({ kind: 'prReady', title: 'Pull request ready', body: `${repoName}#${number}: ${f.title}`, link: `/runs/${getRunId()}`, tag: `pr-${repoName}-${number}` });
      },
    },
    { say: `Opened [${repoName}#${number}](${url}) with the fix and regression tests (217 passing). Review requested from ${PEOPLE[2].name}.` },
  ];
}

// ---------- instructions ----------

const BUILTIN = `You are running the daily production monitoring for the services below. The human is not watching: work autonomously, read-only, and finish with \`submit_report\`.

Monitoring window: {{windowFrom}} to {{windowTo}} (UTC; local time zone {{timezone}}).
Baseline window for comparisons: {{baselineFrom}} to {{windowFrom}}.
Services (Datadog service tag): {{services}}
Environments (Datadog env tag): {{envs}}

MCP servers to use:
- Datadog: \`{{datadogServer}}\`.
{{#if githubServer}}
- GitHub code: \`{{githubServer}}\`{{#if githubOrgs}} (organizations: {{githubOrgs}}){{/if}}.
{{else}}
- No GitHub server is available: skip the code analysis and say so.
{{/if}}
{{#if databases}}
- Databases (read-only):
{{databases}}
{{/if}}
{{#if snykServer}}
- Snyk vulnerability reports: \`{{snykServer}}\`.
{{/if}}
{{#if serviceRepos}}
Repositories per service: {{serviceRepos}}.
{{/if}}
{{#if servicesWithoutRepo}}
Find the GitHub repository of {{servicesWithoutRepo}}.
{{/if}}

Steps (call \`report_progress\` at the start of each step):
1. Errors: count error logs per service/env in the window and the baseline, group them into patterns, check APM error spans, incidents and monitors. Give up to 5 log lines per finding with their correlation id.
2. Performance: p95/p99 latency, request and error rates versus the baseline; flag degradations above 20%. Check CPU, memory and restarts.
3. Data: query the matching database for the identifiers in the errors (small SELECTs with LIMIT). Never change data.
4. Code: find the code that produced each significant error and explain where and why it fails.
5. Fix: propose a fix per finding: an idempotent SQL script with a preview SELECT and a rollback (never run it), and/or the repository, files and a diff.
{{#if checkSecurity}}
6. Dependencies and security: open Dependabot pull requests (checks, conflicts, reviews) and Snyk vulnerabilities per repository.
{{/if}}
{{#if checkSecurity}}7{{else}}6{{/if}}. Call \`submit_report\` exactly once with the structured report.

Severity: critical = outage or data loss; high = failing business flow; medium = recurring errors with limited impact; low = noise; info = observations.
Be factual and cite evidence. Do not include secrets or personal data.`;

const VARIABLES: Record<string, string> = {
  windowFrom: 'Start of the monitoring window (ISO UTC)',
  windowTo: 'End of the monitoring window (ISO UTC)',
  baselineFrom: 'Start of the baseline window, which ends at windowFrom',
  timezone: 'Local time zone',
  services: 'Datadog services, comma-separated',
  envs: 'Datadog environments, comma-separated',
  datadogServer: 'Datadog MCP server name',
  githubServer: 'GitHub MCP server name (empty when unavailable)',
  githubOrgs: 'GitHub organizations, comma-separated',
  databases: 'One "  - `server` (kind, env X)" line per database MCP server (empty when none)',
  snykServer: 'Snyk MCP server name (empty when unavailable)',
  serviceRepos: '"service = owner/repo" pairs separated by "; " (empty when none)',
  servicesWithoutRepo: 'Services without a configured repository, comma-separated',
  checkDependabot: 'Dependabot check enabled',
  checkSnyk: 'Snyk check enabled',
  checkSecurity: 'Dependabot or Snyk check enabled',
};

let template = BUILTIN;

function render(text: string): string {
  const w = windows(1)[0];
  const repos = config.serviceRepos ?? {};
  const values: Record<string, string> = {
    windowFrom: iso(w.from),
    windowTo: iso(w.to),
    baselineFrom: iso(w.from - (w.to - w.from)),
    timezone: config.timezone,
    services: config.services.join(', '),
    envs: config.envs.join(', '),
    datadogServer: MCP_NAMES.datadog,
    githubServer: MCP_NAMES.github,
    githubOrgs: config.githubOrgs.join(', '),
    databases: config.envs.map((e) => `  - \`${MCP_NAMES.db(e)}\` (PostgreSQL, env ${e})`).join('\n'),
    snykServer: config.checkSnyk ? MCP_NAMES.snyk : '',
    serviceRepos: Object.entries(repos).filter(([s]) => config.services.includes(s)).map(([s, r]) => `${s} = ${r}`).join('; '),
    servicesWithoutRepo: config.services.filter((s) => !repos[s]).join(', '),
    checkDependabot: config.checkDependabot ? 'true' : '',
    checkSnyk: config.checkSnyk ? 'true' : '',
    checkSecurity: config.checkDependabot || config.checkSnyk ? 'true' : '',
  };
  let out = text.replace(/^[ \t]*(\{\{(?:#if [^}]+|else|\/if)\}\})[ \t]*\r?\n/gm, '$1');
  const block = /\{\{#if (\w+)\}\}((?:(?!\{\{#if )[\s\S])*?)\{\{\/if\}\}/;
  for (let m = block.exec(out); m; m = block.exec(out)) {
    const [yes, no = ''] = m[2].split('{{else}}');
    out = out.slice(0, m.index) + (values[m[1]] ? yes : no) + out.slice(m.index + m[0].length);
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? '').replace(/\n{3,}/g, '\n\n');
}

// ---------- exports ----------

function toMarkdown(rec: ReportRecord): string {
  const r = rec.report!;
  const lines = [
    `# Monitoring ${utc(Date.parse(rec.windowFrom))} to ${utc(Date.parse(rec.windowTo))}`,
    '',
    `**Overall status:** ${r.overallStatus}`,
    '',
    r.summary,
    '',
    '## Service health',
    '',
    '| Service | Env | Status | Errors | Change | p95 ms | Change |',
    '|---|---|---|---|---|---|---|',
    ...r.services.map((s) => `| ${s.service} | ${s.env} | ${s.status} | ${s.errorCount ?? ''} | ${s.errorChange ?? ''} | ${s.p95LatencyMs ?? ''} | ${s.latencyChange ?? ''} |`),
    '',
    `## Findings (${r.findings.length})`,
  ];
  for (const f of r.findings) {
    lines.push('', `### [${f.severity}] ${f.title}`, '', `${f.service} / ${f.env} / ${f.category}${f.occurrences ? ` / ${f.occurrences} occurrences` : ''}`, '', f.description);
    if (f.rootCause) {
      lines.push('', `**Likely root cause:** ${f.rootCause}`);
    }
    if (f.proposedFix) {
      lines.push('', `**Proposed fix (${f.fixType}):** ${f.proposedFix}`);
    }
    if (f.dataFixScript) {
      lines.push('', '**Data fix script (suggestion, not executed):**', '', '```sql', f.dataFixScript.script, '```');
    }
    if (f.codeFix?.patch) {
      lines.push('', `**Code fix** in ${f.codeFix.repository}:`, '', '```diff', f.codeFix.patch, '```');
    }
    for (const l of f.logs ?? []) {
      lines.push(`- \`${l.timestamp}\` CorrelationId [${l.correlationId}](${l.correlationUrl})`);
    }
  }
  if (r.incidents.length) {
    lines.push('', '## Incidents', '', ...r.incidents.map((i) => `- [${i.id}](${i.url}) ${i.title} (${i.severity}, ${i.status})`));
  }
  if (r.performance.length) {
    lines.push('', '## Performance', '', '| Service | Env | Metric | Current | Baseline | Change |', '|---|---|---|---|---|---|', ...r.performance.map((p) => `| ${p.service} | ${p.env} | ${p.metric} | ${p.current} | ${p.baseline} | ${p.change} |`));
  }
  if (r.securitySummary) {
    lines.push('', '## Dependencies and security', '', r.securitySummary);
  }
  lines.push('', '## Recommendations', '', ...r.recommendations.map((x) => `- ${x}`));
  return lines.join('\n');
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
const inline = (s: string): string => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');

function toHtml(rec: ReportRecord): string {
  const r = rec.report!;
  const color: Record<string, string> = { ok: 'Green', healthy: 'Green', warning: 'Yellow', degraded: 'Yellow', error: 'Red', incident: 'Red', critical: 'Red', high: 'Red', medium: 'Yellow', low: 'Blue', info: 'Grey' };
  const pill = (s: string): string => `<span data-status="${color[s] ?? 'Grey'}"><strong>${esc(s.toUpperCase())}</strong></span>`;
  const parts = [
    `<h1>Monitoring ${esc(utc(Date.parse(rec.windowFrom)))} to ${esc(utc(Date.parse(rec.windowTo)))}</h1>`,
    `<p>Overall status: ${pill(r.overallStatus)}</p>`,
    ...r.summary.split('\n').filter(Boolean).map((l) => (l.startsWith('- ') ? `<ul><li>${inline(l.slice(2))}</li></ul>` : `<p>${inline(l)}</p>`)),
    '<h2>Service health</h2>',
    '<table><tr><th>Service</th><th>Env</th><th>Status</th><th>Errors</th><th>Change</th><th>p95 ms</th><th>Change</th></tr>',
    ...r.services.map((s) => `<tr><td>${esc(s.service)}</td><td>${s.env}</td><td>${pill(s.status)}</td><td>${s.errorCount ?? ''}</td><td>${s.errorChange ?? ''}</td><td>${s.p95LatencyMs ?? ''}</td><td>${s.latencyChange ?? ''}</td></tr>`),
    '</table>',
    `<h2>Findings (${r.findings.length})</h2>`,
    ...r.findings.map((f) =>
      [
        `<h3>${pill(f.severity)} ${esc(f.title)}</h3>`,
        `<p><em>${esc(f.service)} / ${f.env} / ${f.category}${f.occurrences ? ` / ${f.occurrences} occurrences` : ''}</em></p>`,
        `<p>${inline(f.description)}</p>`,
        f.rootCause ? `<p><strong>Likely root cause:</strong> ${inline(f.rootCause)}</p>` : '',
        f.proposedFix ? `<p><strong>Proposed fix (${f.fixType}):</strong> ${inline(f.proposedFix)}</p>` : '',
        f.dataFixScript ? `<p><strong>Data fix script</strong> (suggestion, not executed)</p><pre><code class="language-sql">${esc(f.dataFixScript.script)}</code></pre>` : '',
        f.codeFix?.patch ? `<p><strong>Code fix</strong> in ${esc(f.codeFix.repository)}</p><pre><code class="language-diff">${esc(f.codeFix.patch)}</code></pre>` : '',
        (f.logs ?? []).length ? `<ul>${(f.logs ?? []).map((l) => `<li><code>${esc(l.timestamp ?? '')}</code> CorrelationId <a href="${esc(l.correlationUrl ?? '')}">${esc(l.correlationId ?? '')}</a></li>`).join('')}</ul>` : '',
      ].join(''),
    ),
    r.incidents.length ? `<h2>Incidents</h2><ul>${r.incidents.map((i) => `<li><a href="${esc(i.url ?? '')}">${esc(i.id)}</a> ${esc(i.title)} (${esc(i.severity ?? '')}, ${esc(i.status ?? '')})</li>`).join('')}</ul>` : '',
    r.securitySummary ? `<h2>Dependencies and security</h2>${r.securitySummary.split('\n').filter(Boolean).map((l) => `<p>${inline(l.replace(/^- /, ''))}</p>`).join('')}` : '',
    `<h2>Recommendations</h2><ul>${r.recommendations.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`,
  ];
  return `<!doctype html><html><head><meta charset="utf-8"><title>Monitoring ${esc(rec.windowTo.slice(0, 10))}</title></head><body>${parts.join('\n')}</body></html>`;
}

function csvTable(header: string[], rows: unknown[][]): string {
  const q = (v: unknown): string => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return [header.join(','), ...rows.map((r) => r.map(q).join(','))].join('\n');
}

function toCsv(rec: ReportRecord): string {
  const q = (v: unknown): string => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = rec.report!.findings.map((f) => [f.severity, f.service, f.env, f.category, f.title, f.occurrences, f.fixType, f.codeFix?.repository].map(q).join(','));
  return ['severity,service,env,category,title,occurrences,fixType,repository', ...rows].join('\n');
}

// ---------- services health ----------

let servicesConfig: ServicesConfig | null = { services: [...SERVICES], envs: ['dev', 'stg', 'prd'] };

const EXTRA_SERVICES = ['webhook-dispatcher', 'notification-service', 'auth-gateway', 'pricing-engine', 'report-scheduler', 'ledger-sync'];
const RANGE_MS: Record<Range, number> = { '1h': HOUR, '6h': 6 * HOUR, '1d': DAY, '7d': 7 * DAY };

const VERSIONS: Record<string, Record<string, { current: { tag: string; pods: number }[]; deployedHoursAgo: number; previous?: string }>> = {
  'payments-api': {
    dev: { current: [{ tag: '2.16.0-rc.3', pods: 1 }], deployedHoursAgo: 3, previous: '2.16.0-rc.2' },
    stg: { current: [{ tag: '2.15.0', pods: 2 }], deployedHoursAgo: 28, previous: '2.14.3' },
    prd: { current: [{ tag: '2.14.3', pods: 4 }], deployedHoursAgo: 6 * 24, previous: '2.14.2' },
  },
  'invoice-worker': {
    dev: { current: [{ tag: '3.8.1', pods: 1 }], deployedHoursAgo: 2, previous: '3.8.0' },
    stg: { current: [{ tag: '3.8.1', pods: 1 }, { tag: '3.8.0', pods: 1 }], deployedHoursAgo: 0.3, previous: '3.7.4' },
    prd: { current: [{ tag: '3.8.0', pods: 3 }], deployedHoursAgo: 9, previous: '3.7.4' },
  },
  'billing-bff': {
    dev: { current: [{ tag: '1.22.0', pods: 1 }], deployedHoursAgo: 20, previous: '1.21.4' },
    stg: { current: [{ tag: '1.22.0', pods: 2 }], deployedHoursAgo: 44 },
    prd: { current: [{ tag: '1.21.4', pods: 3 }], deployedHoursAgo: 15 * 24 },
  },
  'customer-portal': {
    dev: { current: [{ tag: '5.3.0-beta.7', pods: 1 }], deployedHoursAgo: 1, previous: '5.3.0-beta.6' },
    stg: { current: [{ tag: '5.2.2', pods: 2 }], deployedHoursAgo: 52, previous: '5.2.1' },
    prd: { current: [{ tag: '5.2.2', pods: 3 }], deployedHoursAgo: 30, previous: '5.2.1' },
  },
};

const POINTS = 72;
const MIB = 1024 ** 2;

function series(seed: string, from: number, to: number, base: number, wave: number, shape?: (i: number) => number): Series {
  const r = rng(seed);
  const values = Array.from({ length: POINTS }, (_, i) => {
    const v = base * (1 + wave * Math.sin((i / POINTS) * Math.PI * 4 + r()) + (r() - 0.5) * 0.15) * (shape?.(i) ?? 1);
    return Math.max(0, Number(v.toFixed(4)));
  });
  return { start: from, intervalMs: Math.round((to - from) / POINTS), values };
}

function envHealth(service: string, env: string, range: Range, from: number, to: number): EnvHealth {
  const r = rng(`${service}-${env}`);
  const known = VERSIONS[service]?.[env];
  const fallback = { current: [{ tag: `1.${Math.floor(r() * 9)}.${Math.floor(r() * 20)}`, pods: env === 'prd' ? 2 : 1 }], deployedHoursAgo: 24 * (2 + Math.floor(r() * 20)) };
  const v = known ?? fallback;
  const deployedAt = Date.now() - v.deployedHoursAgo * HOUR;
  const versions = [
    ...v.current.map((c) => ({ tag: c.tag, firstSeen: deployedAt, lastSeen: to })),
    ...('previous' in v && v.previous ? [{ tag: v.previous, firstSeen: deployedAt - 6 * DAY, lastSeen: deployedAt }] : []),
  ];
  const scale = env === 'prd' ? 1 : env === 'stg' ? 0.55 : 0.3;
  const oom = service === 'invoice-worker' && env === 'stg';
  const memLimit = service === 'invoice-worker' ? 512 * MIB : service === 'customer-portal' ? 256 * MIB : 1024 * MIB;
  const memBase = memLimit * (oom ? 0.78 : 0.35 + r() * 0.25);
  const cpuRequest = service === 'customer-portal' ? 0.1 : 0.25;
  const hours = RANGE_MS[range] / HOUR;
  const errorsPerHour = (BASE_ERRORS[service]?.[env === 'dev' ? 'stg' : env] ?? 2) / 24 + (service === 'invoice-worker' && env === 'prd' ? 30 : 0) + (service === 'payments-api' && env === 'prd' ? 4 : 0);
  return {
    env,
    current: v.current,
    versions,
    restarts: oom ? 7 : r() > 0.8 ? 1 : 0,
    cpu: series(`${service}${env}cpu${range}`, from, to, cpuRequest * scale * (0.6 + r()), 0.35),
    cpuRequest,
    cpuLimit: service === 'invoice-worker' ? 1 : undefined,
    memory: series(`${service}${env}mem${range}`, from, to, memBase, 0.06, oom ? (i) => 0.8 + 0.26 * ((i % 18) / 17) : undefined),
    memoryRequest: memLimit * 0.75,
    memoryLimit: memLimit,
    errors: Math.round(errorsPerHour * hours * (env === 'dev' ? 0.4 : 1)),
    warnings: Math.round(errorsPerHour * hours * 2.6 * scale),
    logsUrl: ddLogsUrl(`service:${service} env:${env} status:(error OR warn)`),
  };
}

function servicesView(range: Range): ServicesView {
  const to = Date.now();
  const from = to - RANGE_MS[range];
  const cfg = servicesConfig ?? { services: [], envs: [] };
  const items: ServiceHealth[] = cfg.services.map((service) => ({
    service,
    envs: cfg.envs.filter((env) => env !== 'local' || service === 'customer-portal').map((env) => envHealth(service, env, range, from, to)),
  }));
  return { range, from, to, historyFrom: to - 14 * DAY, fetchedAt: Date.now(), items };
}

let catalogAt = Date.now() - 3 * HOUR;

function catalog(): Catalog {
  const all = [...SERVICES, ...EXTRA_SERVICES];
  const envs = ['dev', 'stg', 'prd', 'local'];
  const services = all.map((name) => ({
    name,
    envs: envs.filter((e) => e !== 'local' || name === 'customer-portal' || name === 'payments-api').map((env) => ({ env, count: Math.round(rng(name + env)() * 40_000) + 500 })),
  }));
  return { services, envs: envs.map((env) => ({ env, services: services.filter((s) => s.envs.some((e) => e.env === env)).length })), fetchedAt: catalogAt };
}

// ---------- endpoints ----------

route('GET', '/api/monitoring', (): Overview => ({ config, datadogServer: MCP_NAMES.datadog, nextRunAt: nextRunAt(), latest: records[0] ? summary(records[0]) : null }));

route('GET', '/api/monitoring/catalog', async (req) => {
  if (req.query.get('refresh')) {
    await sleep(1500);
    catalogAt = Date.now();
  }
  return catalog();
});

route('PUT', '/api/monitoring/config', (req) => {
  const input = req.body as Partial<MonitoringConfig>;
  config = { ...config, ...input, serviceRepos: input.serviceRepos ?? config.serviceRepos };
  if (!config.services.length || !config.envs.length) {
    throw new DemoHttpError(400, 'Pick at least one service and one environment.');
  }
  emit('monitoring', { config: true });
  return config;
});

route('GET', '/api/monitoring/instructions', (): InstructionsView => ({ template, custom: template.trim() !== BUILTIN.trim(), builtin: BUILTIN, variables: VARIABLES }));

route('PUT', '/api/monitoring/instructions', (req) => {
  const text = typeof req.body.template === 'string' ? (req.body.template as string) : BUILTIN;
  if (!text.includes('submit_report')) {
    throw new DemoHttpError(400, 'The instructions must mention submit_report, otherwise the agent never returns the report.');
  }
  template = text.trim() ? text : BUILTIN;
  return { template, custom: template.trim() !== BUILTIN.trim() };
});

route('POST', '/api/monitoring/instructions/preview', (req) => {
  const text = String(req.body.template ?? '');
  if (!text.includes('submit_report')) {
    throw new DemoHttpError(400, 'The instructions must mention submit_report.');
  }
  return { prompt: render(text) };
});

route('GET', '/api/monitoring/preflight', () => []);

route('GET', '/api/monitoring/services/config', () => ({ config: servicesConfig, suggested: { services: config.services, envs: config.envs } }));

route('PUT', '/api/monitoring/services/config', (req) => {
  const input = req.body as Partial<ServicesConfig>;
  if (!input.services?.length || !input.envs?.length) {
    throw new DemoHttpError(400, 'Pick at least one service and one environment.');
  }
  servicesConfig = { services: input.services, envs: input.envs };
  return servicesConfig;
});

route('GET', '/api/monitoring/services', async (req) => {
  const range = (req.query.get('range') ?? '1d') as Range;
  if (req.query.get('refresh') === '1') {
    await sleep(1200);
  }
  return servicesView(range in RANGE_MS ? range : '1d');
});

route('POST', '/api/monitoring/run', () => {
  const active = runningRecord && records.find((r) => r.id === runningRecord!.id && ['checking', 'running'].includes(r.status));
  if (active) {
    return summary(active);
  }
  const w = windows(1)[0];
  const rec: ReportRecord = {
    id: newId('mon'),
    createdAt: Date.now(),
    status: 'checking',
    trigger: 'manual',
    windowFrom: iso(w.from),
    windowTo: iso(Math.max(w.to, Math.floor(Date.now() / HOUR) * HOUR)),
    config: { ...config },
    issues: [],
  };
  records.unshift(rec);
  touch(rec.id);
  void launch(rec);
  return rec;
});

route('GET', '/api/monitoring/reports', (req) => records.slice(0, Number(req.query.get('limit') ?? 100)).map(summary));

route('GET', '/api/monitoring/reports/:id', (req) => need(req.params.id));

route('POST', '/api/monitoring/reports/:id/continue', (req) => {
  const rec = need(req.params.id);
  if (rec.status !== 'waiting') {
    throw new DemoHttpError(400, 'This monitoring run is not waiting for you.');
  }
  rec.status = 'checking';
  touch(rec.id);
  void launch(rec);
  return rec;
});

route('POST', '/api/monitoring/reports/:id/cancel', async (req) => {
  const rec = need(req.params.id);
  if (rec.runId && rec.status === 'running') {
    await dispatch('POST', `/api/runs/${rec.runId}/stop`);
  }
  if (['checking', 'waiting', 'running'].includes(rec.status)) {
    rec.status = 'cancelled';
    rec.error = 'Stopped';
    runningRecord = undefined;
    touch(rec.id);
  }
  return { ok: true };
});

route('DELETE', '/api/monitoring/reports/:id', (req) => {
  const i = records.findIndex((r) => r.id === req.params.id);
  if (i >= 0) {
    records.splice(i, 1);
  }
  emit('monitoring', { id: req.params.id, deleted: true });
  return { ok: true };
});

route('GET', '/api/monitoring/reports/:id/export', (req) => {
  const rec = need(req.params.id);
  if (!rec.report) {
    throw new DemoHttpError(404, 'No report content');
  }
  const format = req.query.get('format') ?? 'md';
  switch (format) {
    case 'md':
      return toMarkdown(rec);
    case 'html':
    case 'confluence':
      return toHtml(rec);
    case 'csv':
      return toCsv(rec);
    case 'dependabot-csv':
      return csvTable(
        ['repository', 'service', 'number', 'title', 'url', 'package', 'from', 'to', 'update_type', 'security', 'checks', 'mergeable', 'review', 'ready', 'age_days'],
        (rec.report.dependabot ?? []).map((p) => [p.repository, p.service, p.number, p.title, p.url, p.package, p.fromVersion, p.toVersion, p.updateType, p.security, p.checks, p.mergeable, p.review, p.ready, p.ageDays]),
      );
    case 'snyk-csv':
      return csvTable(
        ['project', 'repository', 'service', 'severity', 'issue_id', 'title', 'package', 'version', 'fixed_in', 'fixable', 'dependabot_pr', 'url', 'project_url'],
        (rec.report.vulnerabilities ?? []).flatMap((v) => v.issues.map((i) => [v.project, v.repository, v.service, i.severity, i.id, i.title, i.package, i.version, i.fixedIn, i.fixable, i.dependabotPr, i.url, v.projectUrl])),
      );
    case 'json':
      return JSON.stringify(rec.report, null, 2);
    default:
      throw new DemoHttpError(400, 'Unknown format');
  }
});

route('POST', '/api/monitoring/reports/:id/findings/:fid/fix', (req) => {
  const rec = need(req.params.id);
  const f = rec.report?.findings.find((x) => x.id === req.params.fid);
  if (!f) {
    throw new DemoHttpError(400, 'Finding not found');
  }
  const explicit = typeof req.body.repo === 'string' ? (req.body.repo as string) : '';
  const repoName = (explicit || f.codeFix?.repository || '').replace(/\.git$/, '').split('/').pop();
  if (!repoName) {
    throw new DemoHttpError(400, 'This finding has no repository; pick one.');
  }
  let runId = '';
  const run = startRun({
    kind: 'fix',
    title: `Fix: ${f.title}`,
    prompt: `Fix the monitoring finding "${f.title}" (${f.service}, ${f.env}) in ${slug(repoName)} and open a pull request.\n\n${f.description}`,
    meta: { repo: repoName, branch: `fix/${f.id}`, servers: [MCP_NAMES.github] },
    script: fixScript(rec, f, repoName, () => runId),
    endStatus: 'done',
  });
  runId = run.id;
  f.fixRunId = run.id;
  touch(rec.id);
  return run;
});
