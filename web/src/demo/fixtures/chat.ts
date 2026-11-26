import type { ChatMessage, RunSnapshot } from '../../types';
import { route } from '../router';
import { type Step, seedRun, startRun } from '../runs';
import { DAY, HOUR, MINUTE, ago, newId } from '../util';
import { GITHUB_ORG, MCP_NAMES, ME, PEOPLE, STORIES, TASKS, ddLogsUrl, prUrl, wiUrl } from '../world';

interface ChatBody {
  message?: string;
  servers?: string[];
  environment?: string;
  engine?: string;
  model?: string;
  effort?: string;
  images?: unknown[];
}

const ENVS = ['dev', 'stg', 'prd', 'local'];

const isoDay = (offset: number): string => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const YESTERDAY = isoDay(-1);
const TODAY = isoDay(0);
const YEAR = new Date().getFullYear();

const defaultServers = (env: string): string[] => [MCP_NAMES.datadog, MCP_NAMES.github, MCP_NAMES.ado, MCP_NAMES.confluence, MCP_NAMES.db(env)];

const titleOf = (message: string): string => {
  const line = message.split('\n')[0].trim();
  return line.length > 70 ? `${line.slice(0, 67)}...` : line || 'Screenshot question';
};

const correlation = (): string => `c0a8${Math.random().toString(16).slice(2, 6)}-7f3e-4b1d-9a52-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;

// ---------- scripts ----------

function invoiceScript(env: string): Step[] {
  const db = MCP_NAMES.db(env);
  const dev = MCP_NAMES.db('dev');
  const cid = correlation();
  return [
    { think: `The user asks why invoices fail in ${env}. Start with Datadog: error logs of invoice-worker and payments-api over the last 24 h, grouped by message. Then confirm in ${db} and read the code.` },
    { status: 'running', activity: 'Searching Datadog logs' },
    {
      tool: 'datadog-search_datadog_logs',
      category: 'datadog',
      detail: `query: service:(invoice-worker OR payments-api) env:${env} status:error | from: now-24h`,
      ms: 1600,
      output: [
        '312 logs matched (baseline previous 24h: 4)',
        '',
        'count  service         message',
        `  287  invoice-worker  InvoicePdfRenderException: Template "invoice.fr-CA" not found in /templates (InvoiceId=INV-${YEAR}-118734)`,
        '   21  invoice-worker  Message moved to invoice.render_error after 5 retries',
        '    4  payments-api    PATCH /invoices/{id}/status returned 409 Conflict',
        '',
        `first seen ${YESTERDAY}T21:04:12Z (2 min after deploy invoice-worker 3.8.0), last seen 2 min ago`,
        `sample CorrelationId=${cid}`,
      ].join('\n'),
    },
    { say: `There is a clear spike: **287 \`InvoicePdfRenderException\`** in \`invoice-worker\` since yesterday 21:04 UTC, two minutes after **invoice-worker 3.8.0** was deployed. Let me follow one correlation id end to end.` },
    {
      tool: 'datadog-get_datadog_trace',
      category: 'datadog',
      detail: `correlation id ${cid}`,
      ms: 1300,
      output: [
        `trace 8812734559120044321 - 6 spans - 1.84 s - ERROR`,
        `  billing-bff      POST /invoices/INV-${YEAR}-118734/send              1.84 s`,
        `  payments-api     GET  /customers/CUS-40912/billing-profile         38 ms   locale=fr-CA`,
        `  invoice-worker   consume InvoiceRequested                          1.61 s  ERROR`,
        `    TemplateResolver.Resolve("invoice", "fr-CA")                     2 ms   ERROR Template "invoice.fr-CA" not found`,
        `    retry 1..5 (exponential)                                         1.6 s`,
      ].join('\n'),
    },
    { think: 'The customer locale is fr-CA but only the language templates (invoice.fr, invoice.en) exist. Check how many invoices are stuck and for which locales.' },
    { status: 'running', activity: `Querying ${db} (read-only)` },
    {
      tool: `${db}-query_data`,
      category: 'database',
      detail: `SELECT c.locale, count(*) AS invoices, min(i.created_at) AS oldest FROM invoices i JOIN customers c ON c.id = i.customer_id WHERE i.status = 'PdfFailed' AND i.created_at > now() - interval '1 day' GROUP BY c.locale ORDER BY 2 DESC LIMIT 20;`,
      ms: 1100,
      output: [
        ' locale | invoices | oldest',
        '--------+----------+---------------------',
        ` fr-CA  |       41 | ${YESTERDAY} 21:04:12`,
        ` es-MX  |        4 | ${YESTERDAY} 22:40:51`,
        ` pt-BR  |        2 | ${TODAY} 01:12:09`,
        '(3 rows)  read-only transaction',
      ].join('\n'),
    },
    { tool: 'github-search_code', category: 'github', detail: `repo:${GITHUB_ORG}/invoice-worker "TemplateResolver"`, ms: 900, output: 'src/InvoiceWorker/Rendering/TemplateResolver.cs\nsrc/InvoiceWorker/Rendering/PdfRenderer.cs\ntests/InvoiceWorker.Tests/Rendering/GivenTemplateResolver.cs' },
    {
      tool: 'github-get_file_contents',
      category: 'github',
      detail: `${GITHUB_ORG}/invoice-worker src/InvoiceWorker/Rendering/TemplateResolver.cs @ v3.8.0`,
      ms: 800,
      output: [
        'public Template Resolve(string name, CultureInfo culture)',
        '{',
        '    var key = $"{name}.{culture.Name}";',
        '    return this._templates.TryGetValue(key, out var t)',
        '        ? t',
        '        : throw new InvoicePdfRenderException($"Template \\"{key}\\" not found in {this._root}");',
        '}',
      ].join('\n'),
    },
    { tool: 'github-list_commits', category: 'github', detail: `${GITHUB_ORG}/invoice-worker path:TemplateResolver.cs`, ms: 700, output: `a41c9e2  AB#${TASKS.invoiceLang.id} Pick the PDF template from the customer locale  (${PEOPLE[2].name}, 2 days ago)` },
    {
      say: [
        `## Root cause`,
        '',
        `\`invoice-worker\` **3.8.0** (commit \`a41c9e2\`, AB#${TASKS.invoiceLang.id}) now picks the PDF template from the full customer culture (\`fr-CA\`), but only language templates exist (\`invoice.fr\`, \`invoice.es\`, \`invoice.pt\`). There is **no fallback** from \`fr-CA\` to \`fr\` and then to \`en\`, so every customer with a regional locale fails after 5 retries.`,
        '',
        `| Evidence | Value |`,
        `|---|---|`,
        `| Errors (24 h) | 287 vs 4 the day before |`,
        `| Started | ${YESTERDAY} 21:04 UTC, 2 min after the 3.8.0 deploy |`,
        `| Invoices stuck in \`PdfFailed\` | **47** (fr-CA 41, es-MX 4, pt-BR 2) |`,
        `| Example | [CorrelationId ${cid}](${ddLogsUrl(`@CorrelationId:${cid}`)}) |`,
        '',
        `## Data fix (not executed)`,
        'Re-queue the failed invoices once the code fix is deployed:',
        '```sql',
        `-- preview`,
        `SELECT id, customer_id, status, retry_count FROM invoices`,
        ` WHERE status = 'PdfFailed' AND created_at >= '${YESTERDAY} 21:00:00+00';`,
        '',
        `UPDATE invoices SET status = 'Queued', retry_count = 0, updated_at = now()`,
        ` WHERE status = 'PdfFailed' AND created_at >= '${YESTERDAY} 21:00:00+00';`,
        `-- expected: 47 rows`,
        '```',
        '',
        `## Suggested code fix`,
        '```diff',
        `-    var key = $"{name}.{culture.Name}";`,
        `-    return this._templates.TryGetValue(key, out var t)`,
        `-        ? t`,
        `-        : throw new InvoicePdfRenderException(...);`,
        `+    foreach (var key in new[] { $"{name}.{culture.Name}", $"{name}.{culture.TwoLetterISOLanguageName}", $"{name}.en" })`,
        `+    {`,
        `+        if (this._templates.TryGetValue(key, out var t))`,
        `+        {`,
        `+            return t;`,
        `+        }`,
        `+    }`,
        `+    throw new InvoicePdfRenderException($"No template for {name} ({culture.Name})");`,
        '```',
        `Plus a unit test \`When_Regional_Culture_Has_No_Template_Then_Falls_Back_To_Language\` in \`GivenTemplateResolver\`.`,
      ].join('\n'),
    },
    {
      permission: `Run the UPDATE on ${dev} inside a transaction with ROLLBACK, to check the row count on dev data?`,
      denied: [{ say: `OK, nothing was executed. The script above stays a suggestion: run it yourself on ${env} after the 3.8.1 deploy.` }],
    },
    {
      tool: `${dev}-update_values`,
      category: 'database',
      detail: `BEGIN; UPDATE invoices SET status = 'Queued', retry_count = 0 WHERE status = 'PdfFailed' AND created_at >= now() - interval '1 day'; ROLLBACK;`,
      ms: 1200,
      output: 'UPDATE 3\nROLLBACK - no change was kept',
    },
    { say: `Dry run on **dev**: the statement matches 3 rows there and was rolled back, so the WHERE clause is safe. On ${env} it should touch the 47 invoices above. Want me to open a pull request with the code fix in \`${GITHUB_ORG}/invoice-worker\`?` },
  ];
}

function latencyScript(env: string): Step[] {
  return [
    { think: `Latency question. Compare p95/p99 of the APM spans in ${env} with the previous week, then break the slow resources down.` },
    {
      tool: 'datadog-aggregate_spans',
      category: 'datadog',
      detail: `service:billing-bff env:${env} | p95(duration), p99(duration) by resource_name | now-24h vs now-8d..now-7d`,
      ms: 1700,
      output: [
        'resource                                   p95 now   p95 last wk   change',
        'GET /customers/{id}/statement              2.41 s    410 ms        +488%',
        'GET /invoices                              380 ms    350 ms        +9%',
        'POST /payments/intent                      210 ms    205 ms        +2%',
      ].join('\n'),
    },
    {
      tool: 'datadog-search_datadog_spans',
      category: 'datadog',
      detail: `service:payments-api env:${env} resource_name:"GET /customers/{id}/balance" @duration:>1s`,
      ms: 1400,
      output: [
        '1,942 spans > 1 s (last 24 h)',
        'slowest child span: postgres.query  SELECT ... FROM ledger_entries WHERE customer_id = $1 ORDER BY booked_at  1.92 s',
        'rows returned avg 18,400',
      ].join('\n'),
    },
    {
      tool: `${MCP_NAMES.db(env)}-query_data`,
      category: 'database',
      detail: `EXPLAIN (FORMAT TEXT) SELECT * FROM ledger_entries WHERE customer_id = 'CUS-40912' ORDER BY booked_at DESC LIMIT 50;`,
      ms: 900,
      output: 'Limit  (cost=48211.33..48211.46 rows=50)\n  ->  Sort  (cost=48211.33..48257.40 rows=18428)\n        Sort Key: booked_at DESC\n        ->  Seq Scan on ledger_entries  (cost=0.00..47599.12 rows=18428)\n              Filter: (customer_id = \'CUS-40912\')',
    },
    { tool: 'github-search_code', category: 'github', detail: `repo:${GITHUB_ORG}/payments-api "ledger_entries" migration`, ms: 800, output: 'migrations/20241119_ledger_entries_partition.sql  (dropped ix_ledger_customer_booked when re-partitioning)' },
    {
      say: [
        `## Why \`billing-bff\` is slow in ${env}`,
        '',
        `The customer statement page went from **410 ms to 2.4 s p95** because \`payments-api\` now does a **sequential scan on \`ledger_entries\`** (1.9 s per call). The migration \`20241119_ledger_entries_partition.sql\` re-created the table without the composite index \`ix_ledger_customer_booked\`.`,
        '',
        '**Fix (migration, not executed):**',
        '```sql',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_ledger_customer_booked',
        '    ON ledger_entries (customer_id, booked_at DESC);',
        '```',
        'Expected: the query drops back to an index scan (~5 ms). I would also add a Datadog monitor on p95 of `GET /customers/{id}/statement` > 800 ms.',
      ].join('\n'),
    },
  ];
}

function workItemScript(message: string, env: string): Step[] {
  const id = Number(/AB#?\s*(\d+)/i.exec(message)?.[1] ?? /\b(4\d{4})\b/.exec(message)?.[1] ?? STORIES.retries.id);
  const story = Object.values(STORIES).find((s) => s.id === id) ?? STORIES.retries;
  const task = Object.values(TASKS).find((t) => t.parent === story.id);
  return [
    { think: `The user refers to work item ${id}. Read it in Azure DevOps with its children and comments before anything else.` },
    {
      tool: 'azure-devops-wit_get_work_item',
      category: 'ado',
      detail: `id: ${id} expand: relations`,
      ms: 1200,
      output: [
        `User Story ${story.id} - ${story.title}`,
        `State: Active   Sprint: Sprint 42   Assigned: ${PEOPLE[1].name}`,
        'Acceptance criteria:',
        '  1. Failed deliveries are retried 5 times with exponential backoff (2s, 4s, 8s, 16s, 32s) plus jitter',
        '  2. After the last attempt the delivery is marked Failed and visible in the portal',
        '  3. A 410 Gone response stops the retries immediately',
        `Children: ${task ? `Task ${task.id} ${task.title}` : 'none'}`,
      ].join('\n'),
    },
    { tool: 'azure-devops-wit_list_work_item_comments', category: 'ado', detail: `id: ${id}`, ms: 700, output: `${PEOPLE[3].name}: Product confirmed jitter of +/- 20%.\n${PEOPLE[2].name}: PR is up for the policy part, the portal part is next sprint.` },
    { tool: 'github-search_pull_requests', category: 'github', detail: `repo:${GITHUB_ORG}/payments-api AB#${task?.id ?? id}`, ms: 900, output: `#418 AB#${task?.id ?? id} Exponential backoff policy for webhook retries (open, checks passing, 1 approval)` },
    {
      tool: 'github-pull_request_read',
      category: 'github',
      detail: `${GITHUB_ORG}/payments-api#418 get_diff`,
      ms: 1000,
      output: '+ services.AddResiliencePipeline("webhooks", b => b.AddRetry(new() {\n+     MaxRetryAttempts = 5, BackoffType = DelayBackoffType.Exponential,\n+     Delay = TimeSpan.FromSeconds(2), UseJitter = true,\n+     ShouldHandle = new PredicateBuilder().Handle<HttpRequestException>() }));',
    },
    {
      tool: `${MCP_NAMES.db(env)}-query_data`,
      category: 'database',
      detail: `SELECT status, count(*) FROM webhook_deliveries WHERE created_at > now() - interval '7 days' GROUP BY status;`,
      ms: 800,
      output: ' status    | count\n-----------+-------\n Delivered | 18234\n Retrying  |   112\n Failed    |    37',
    },
    {
      say: [
        `## AB#${story.id} - ${story.title}`,
        '',
        '| Acceptance criterion | Status in PR #418 |',
        '|---|---|',
        '| 5 retries, exponential backoff with jitter | Done (`AddRetry`, 2 s base, jitter on) |',
        '| Failed after last attempt, visible in portal | **Missing**: no status update on exhaustion; portal part planned next sprint |',
        '| `410 Gone` stops retries | **Missing**: `ShouldHandle` retries every `HttpRequestException`, including 410 |',
        '',
        `In ${env}, 37 deliveries are already \`Failed\` and 112 are \`Retrying\`. I suggest adding a \`.HandleResult(r => r.StatusCode != HttpStatusCode.Gone)\` predicate and an \`OnRetry\` exhaustion handler before merging. [Open the story](${wiUrl(story.id)}) - [PR #418](${prUrl('payments-api', 418)})`,
      ].join('\n'),
    },
  ];
}

function connectivityScript(servers: string[]): Step[] {
  return [
    { tool: 'list_mcp_servers', category: 'tool', detail: 'orchestrator', ms: 600, output: servers.join('\n') || 'none' },
    { say: `I'm working. I can see ${servers.length} MCP server${servers.length === 1 ? '' : 's'}: ${servers.map((s) => `\`${s}\``).join(', ') || 'none'}.` },
  ];
}

function genericScript(message: string, env: string): Step[] {
  return [
    { think: `Open question: "${message.slice(0, 120)}". Look for internal documentation first, then recent signals in ${env}.` },
    { tool: 'confluence-search', category: 'confluence', detail: `cql: text ~ "${message.split(/\s+/).slice(0, 4).join(' ')}" AND space = PAY`, ms: 1100, output: '3 pages\n- Payments Squad / Runbooks / Invoice pipeline\n- Payments Squad / Architecture / Billing BFF\n- Payments Squad / How-to / Local setup with Docker' },
    { tool: 'datadog-search_datadog_logs', category: 'datadog', detail: `env:${env} status:(error OR warn) service:(payments-api OR invoice-worker OR billing-bff) | now-4h`, ms: 1300, output: '58 logs - nothing unusual (baseline 61)\ntop: payments-api WARN Slow request GET /invoices 1.2 s (12)' },
    { tool: 'github-search_code', category: 'github', detail: `org:${GITHUB_ORG} ${message.split(/\s+/).slice(0, 3).join(' ')}`, ms: 900, output: `${GITHUB_ORG}/payments-api src/Payments.Api/Program.cs\n${GITHUB_ORG}/billing-bff src/Billing.Bff/Clients/IPaymentsApi.cs` },
    {
      say: [
        `Here is what I found for **${env}**:`,
        '',
        '- The **Invoice pipeline** runbook on Confluence covers this flow: `billing-bff` → `payments-api` → `invoice-worker` (RabbitMQ `invoice.requested`).',
        '- Datadog shows nothing abnormal in the last 4 hours (58 warnings/errors vs 61 baseline).',
        `- The code entry points are \`Program.cs\` in \`payments-api\` and the Refit client \`IPaymentsApi\` in \`billing-bff\`.`,
        '',
        'Tell me the identifier (invoice, customer, correlation id) you care about and I will trace it through the logs and the database.',
      ].join('\n'),
    },
  ];
}

function followUp(env: string): (text: string) => Step[] {
  return (text) => {
    if (/\b(pr|pull request|fix it|open)\b/i.test(text)) {
      const n = 197;
      return [
        { tool: 'github-create_branch', category: 'github', detail: `${GITHUB_ORG}/invoice-worker fix/template-locale-fallback from main`, ms: 800, output: 'branch created' },
        { tool: 'github-create_or_update_file', category: 'github', detail: 'src/InvoiceWorker/Rendering/TemplateResolver.cs', ms: 900, output: 'commit 5be21f0' },
        { tool: 'github-create_or_update_file', category: 'github', detail: 'tests/InvoiceWorker.Tests/Rendering/GivenTemplateResolver.cs', ms: 800, output: 'commit 9d04c7a' },
        { tool: 'github-create_pull_request', category: 'github', detail: 'AB#48237 fix: Fall back to the language template when the regional one is missing', ms: 1000, output: prUrl('invoice-worker', n) },
        { meta: { prUrl: prUrl('invoice-worker', n), repo: 'invoice-worker', branch: 'fix/template-locale-fallback' } },
        { say: `Done: [invoice-worker#${n}](${prUrl('invoice-worker', n)}) with the fallback and a unit test. CI is running; the data fix stays for you to run after the deploy.` },
      ];
    }
    if (/\b(sql|script|query|rows?)\b/i.test(text)) {
      return [
        { tool: `${MCP_NAMES.db(env)}-query_data`, category: 'database', detail: `SELECT id, customer_id, status FROM invoices WHERE status = 'PdfFailed' ORDER BY created_at LIMIT 5;`, ms: 900, output: ` id              | customer_id | status\n INV-${YEAR}-118734 | CUS-40912   | PdfFailed\n INV-${YEAR}-118741 | CUS-11873   | PdfFailed\n INV-${YEAR}-118755 | CUS-40877   | PdfFailed\n(5 of 47 rows)` },
        { say: 'Those are the first affected rows; the script I gave only targets `PdfFailed` invoices created after the deploy, so it is idempotent. I never run write statements on prd: copy it and run it with your own access.' },
      ];
    }
    return [
      { think: `Follow-up: "${text.slice(0, 100)}".` },
      { tool: 'datadog-search_datadog_logs', category: 'datadog', detail: `env:${env} "${text.split(/\s+/).slice(0, 3).join(' ')}" | now-24h`, ms: 1000, output: '12 logs matched' },
      { say: 'Checked: the 12 matching logs all belong to the same pattern as above, so the answer does not change. Anything else you want me to look at?' },
    ];
  };
}

route('POST', '/api/chat', (req) => {
  const body = req.body as ChatBody;
  const message = String(body.message ?? '').trim() || '(screenshot)';
  const environment = ENVS.includes(body.environment ?? '') ? body.environment : undefined;
  const env = environment ?? 'prd';
  const servers = Array.isArray(body.servers) ? body.servers : defaultServers(env);
  const lower = message.toLowerCase();
  const script = /connectivity test/.test(lower)
    ? connectivityScript(servers)
    : /\bab#?\s*\d+|work item|user story|\bstory\b|\btask\b/.test(lower)
      ? workItemScript(message, env)
      : /slow|latenc|perf|timeout|p9[59]|lag/.test(lower)
        ? latencyScript(env)
        : /invoice|fail|error|exception|\b5\d\d\b|crash|broken/.test(lower)
          ? invoiceScript(env)
          : genericScript(message, env);
  return startRun({
    kind: 'chat',
    title: titleOf(message),
    prompt: message,
    meta: { environment, servers, engine: body.engine ?? 'copilot', model: body.engine === 'openai' ? undefined : (body.model ?? 'claude-sonnet-4.5'), effort: body.engine === 'openai' ? undefined : body.effort || undefined },
    script,
    onMessage: followUp(env),
  });
});

// ---------- history ----------

const tool = (title: string, category: string, detail: string, output: string): Omit<ChatMessage, 'ts'> => ({
  role: 'tool',
  text: '',
  tool: { id: newId('tool'), title, category, status: 'completed', detail, output, startedAt: Date.now() },
});
const user = (text: string): Omit<ChatMessage, 'ts'> => ({ role: 'user', text });
const agent = (text: string): Omit<ChatMessage, 'ts'> => ({ role: 'agent', text });
const thought = (text: string): Omit<ChatMessage, 'ts'> => ({ role: 'thought', text });

export const SEEDED_CHATS: RunSnapshot[] = [
  seedRun({
    kind: 'chat',
    title: `Why did invoice INV-${YEAR}-118734 not send yesterday?`,
    status: 'idle',
    at: ago(2 * HOUR + 14 * MINUTE),
    meta: { environment: 'prd', servers: defaultServers('prd'), lastUserAt: ago(2 * HOUR + 20 * MINUTE) },
    onMessage: followUp('prd'),
    transcript: [
      user(`Why did invoice INV-${YEAR}-118734 not send yesterday? Check Datadog and the prd database.`),
      thought('Trace the invoice id in Datadog, then read its row in payments-db-prd.'),
      tool('datadog-search_datadog_logs', 'datadog', `env:prd "INV-${YEAR}-118734" | now-2d`, '7 logs\ninvoice-worker ERROR InvoicePdfRenderException: Template "invoice.fr-CA" not found (x6)\ninvoice-worker WARN Message moved to invoice.render_error'),
      tool('payments-db-prd-query_data', 'database', `SELECT id, status, retry_count, updated_at FROM invoices WHERE id = 'INV-${YEAR}-118734';`, ` id              | status    | retry_count | updated_at\n INV-${YEAR}-118734 | PdfFailed |           5 | ${YESTERDAY} 21:06:44`),
      agent(
        `The PDF rendering failed 5 times because the customer locale is **fr-CA** and only the \`invoice.fr\` template exists (regression of invoice-worker 3.8.0). The invoice is in \`PdfFailed\`; re-queue it after the fix with:\n\n\`\`\`sql\nUPDATE invoices SET status = 'Queued', retry_count = 0 WHERE id = 'INV-${YEAR}-118734' AND status = 'PdfFailed';\n\`\`\`\n(not executed)`,
      ),
    ],
  }),
  seedRun({
    kind: 'chat',
    title: 'Does AB#48251 match its acceptance criteria?',
    status: 'needsInput',
    at: ago(5 * HOUR),
    question: 'Should I also check the stg database for webhook deliveries stuck in Retrying?',
    meta: { environment: 'stg', servers: defaultServers('stg') },
    onMessage: () => [
      { tool: 'payments-db-stg-query_data', category: 'database', detail: "SELECT count(*) FROM webhook_deliveries WHERE status = 'Retrying' AND updated_at < now() - interval '1 hour';", ms: 900, output: ' count\n-------\n    14' },
      { say: '14 deliveries have been `Retrying` for more than an hour on stg: the exhaustion handler is missing, which confirms criterion 2 is not met yet.' },
    ],
    transcript: [
      user(`Does AB#${STORIES.retries.id} match its acceptance criteria? Compare with the open PR.`),
      tool('azure-devops-wit_get_work_item', 'ado', `id: ${STORIES.retries.id}`, `User Story ${STORIES.retries.id} - ${STORIES.retries.title}\n3 acceptance criteria`),
      tool('github-pull_request_read', 'github', `${GITHUB_ORG}/payments-api#418`, 'Exponential backoff policy for webhook retries - open'),
      agent('Criterion 1 (backoff with jitter) is implemented. Criteria 2 and 3 are missing: no `Failed` status on exhaustion and `410 Gone` is retried.'),
      agent('Should I also check the stg database for webhook deliveries stuck in Retrying?'),
    ],
  }),
  seedRun({
    kind: 'chat',
    title: 'Compare p95 of billing-bff between stg and prd',
    status: 'idle',
    at: ago(DAY + 3 * HOUR),
    meta: { servers: [MCP_NAMES.datadog, MCP_NAMES.github] },
    transcript: [
      user('Compare the p95 latency of billing-bff between stg and prd for the last 7 days.'),
      tool('datadog-aggregate_spans', 'datadog', 'service:billing-bff env:(stg OR prd) p95(duration) by env,resource_name | now-7d', 'resource                       stg p95   prd p95\nGET /customers/{id}/statement  390 ms    2.41 s\nGET /invoices                  310 ms    380 ms'),
      agent('Only `GET /customers/{id}/statement` differs: **2.41 s in prd vs 390 ms in stg**. prd has 40x more ledger rows and the `ix_ledger_customer_booked` index is missing since the partition migration of Nov 19.'),
    ],
  }),
  seedRun({
    kind: 'chat',
    title: 'Polly v8 retry with jitter in .NET 9',
    status: 'idle',
    at: ago(3 * DAY + 2 * HOUR),
    meta: { servers: [] },
    transcript: [
      user('How do I configure a Polly v8 retry with exponential backoff and jitter on a typed HttpClient in .NET 9?'),
      agent('Use `Microsoft.Extensions.Http.Resilience`:\n\n```csharp\nbuilder.Services.AddHttpClient<IWebhookClient, WebhookClient>()\n    .AddResilienceHandler("webhooks", b => b.AddRetry(new HttpRetryStrategyOptions\n    {\n        MaxRetryAttempts = 5,\n        BackoffType = DelayBackoffType.Exponential,\n        Delay = TimeSpan.FromSeconds(2),\n        UseJitter = true,\n    }));\n```\n`HttpRetryStrategyOptions` already handles 5xx, 408 and 429; add `ShouldHandle` to exclude `410 Gone`.'),
    ],
  }),
  seedRun({
    kind: 'chat',
    title: 'Find customers with duplicated refunds in stg',
    status: 'idle',
    at: ago(4 * DAY + 6 * HOUR),
    meta: { environment: 'stg', servers: defaultServers('stg') },
    transcript: [
      user('Find customers with duplicated partial refunds in stg since the refunds endpoint went live.'),
      tool('payments-db-stg-query_data', 'database', 'SELECT payment_id, amount, count(*) FROM refunds GROUP BY payment_id, amount, idempotency_key HAVING count(*) > 1 LIMIT 20;', ' payment_id | amount | count\n PAY-77120  |  25.00 |     2\n PAY-77391  |  10.50 |     2\n(2 rows)'),
      tool('datadog-search_datadog_logs', 'datadog', 'env:stg service:payments-api "duplicate key" | now-7d', '9 logs: 23505 duplicate key value violates unique constraint "ix_refunds_idempotency_key"'),
      agent(`Two payments have duplicated refunds, both created by a double click in the portal before the idempotency index existed. Since the index, retries fail with **23505** instead of returning the existing refund: \`RefundsController\` should catch the unique violation and return 200 with the first refund (see AB#${TASKS.refundApi.id}).`),
    ],
  }),
  seedRun({
    kind: 'chat',
    title: 'Dead-letter spike on invoice-worker dev',
    status: 'done',
    at: ago(6 * DAY + 1 * HOUR),
    meta: { environment: 'dev', servers: defaultServers('dev') },
    transcript: [
      user('Explain the dead-letter spike on invoice-worker in dev this morning.'),
      tool('datadog-search_datadog_logs', 'datadog', 'env:dev service:invoice-worker "dead-letter" | now-12h', '1,204 logs between 08:02 and 08:19: MessageDeserializationException (InvoiceRequested v2)'),
      agent(`A contract change (InvoiceRequested v2, new required \`Locale\`) was deployed to billing-bff dev 17 minutes before invoice-worker. Messages produced in between were dead-lettered. Nothing to fix in code; replay them from \`invoice.requested_error\` (asked ${ME.name.split(' ')[0]} in the team channel).`),
    ],
  }),
];
