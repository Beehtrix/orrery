/**
 * Scheduled agent automations: a handful of saved automations with run history, and "Run now" streaming a
 * scripted run that queries the MCP servers and posts its result to the team webhook.
 */
import type { Automation, ChatMessage } from '../../types';
import { DemoHttpError, route } from '../router';
import { getRun, seedRun, setTreeSources, startRun, type Step } from '../runs';
import { ago, DAY, emit, HOUR, MINUTE, newId } from '../util';
import { AREA_PATH, ME, PEOPLE, PO, prUrl, SERVICES, SPRINT, STORIES, TASKS, TEAM, wiUrl } from '../world';

type Saved = Omit<Automation, 'lastStatus' | 'nextRunAt'>;
type Transcript = Omit<ChatMessage, 'ts'>[];

const TEAMS_WEBHOOK = 'https://contoso.webhook.office.example/webhookb2/payments-squad/IncomingWebhook/demo';
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const [, PRIYA, MARCUS, SOFIA, DIEGO, HANNAH] = PEOPLE;

const TEMPLATES: Omit<Automation, 'id'>[] = [
  {
    name: 'Daily production error summary',
    description: "Summarize yesterday's production errors from Datadog and suggest likely causes.",
    enabled: false,
    trigger: { type: 'cron', expr: '0 8 * * 1-5' },
    prompt:
      'Using the Datadog MCP server, summarize error logs with env:prd between {{yesterday}} 00:00 and {{date}} 00:00 (UTC). Group them by service and error message, give counts, the first and last occurrence, a likely cause and a suggested fix for each group. End with a ```csv table of the groups.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 30,
    concurrency: 'skip',
  },
  {
    name: 'Daily standup notes',
    description: "What changed on the team's work items and pull requests since the last run.",
    enabled: false,
    trigger: { type: 'cron', expr: '30 8 * * 1-5' },
    prompt:
      'Using the Azure DevOps (ado) MCP server, list work items of the current sprint that changed since {{lastRunAt}} and pull requests created, updated or completed in the same period. Produce short standup notes grouped by person.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 20,
    concurrency: 'skip',
  },
  {
    name: 'MCP connectivity check',
    description: 'Call a cheap read-only tool on each database server and report failures.',
    enabled: false,
    trigger: { type: 'interval', minutes: 240 },
    prompt: 'For every database MCP server available, call its list_databases tool once and report which ones work and which fail, with the error message.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 10,
    concurrency: 'skip',
  },
];

const automations = new Map<string, Saved>();

/** Next time a simple `m h * * dow` cron fires, in the browser's time zone. */
function nextCron(expr: string, from = Date.now()): number | undefined {
  const [m, h, , , dow] = expr.trim().split(/\s+/);
  const minute = Number(m);
  const hours = h === '*' ? [...Array(24).keys()] : h.split(',').map(Number);
  if (!Number.isInteger(minute) || hours.some((x) => !Number.isInteger(x))) {
    return undefined;
  }
  const days = new Set<number>();
  for (const part of (dow ?? '*').split(',')) {
    if (part === '*') {
      [0, 1, 2, 3, 4, 5, 6].forEach((d) => days.add(d));
    } else if (part.includes('-')) {
      const [a, b] = part.split('-').map(Number);
      for (let d = a; d <= b; d++) {
        days.add(d % 7);
      }
    } else {
      days.add(Number(part) % 7);
    }
  }
  for (let offset = 0; offset < 8; offset++) {
    for (const hour of hours) {
      const d = new Date(from);
      d.setDate(d.getDate() + offset);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() > from && days.has(d.getDay())) {
        return d.getTime();
      }
    }
  }
  return undefined;
}

function view(a: Saved): Automation {
  let nextRunAt: number | undefined;
  if (a.enabled && a.trigger.type === 'cron') {
    nextRunAt = nextCron(a.trigger.expr);
  } else if (a.enabled && a.trigger.type === 'interval') {
    nextRunAt = Math.max(Date.now() + MINUTE, (a.lastRunAt ?? Date.now()) + a.trigger.minutes * MINUTE);
  }
  return { ...a, lastStatus: a.lastRunId ? getRun(a.lastRunId)?.status : undefined, nextRunAt };
}

function validate(input: Partial<Automation>, id: string): Saved {
  if (!input.name?.trim()) {
    throw new DemoHttpError(400, 'Name is required.');
  }
  if (!input.prompt?.trim()) {
    throw new DemoHttpError(400, 'Instructions are required.');
  }
  const trigger = input.trigger ?? { type: 'manual' };
  if (trigger.type === 'cron' && trigger.expr.trim().split(/\s+/).length !== 5) {
    throw new DemoHttpError(400, 'Invalid cron expression: expected 5 fields (min hour day month weekday).');
  }
  if (trigger.type === 'interval' && !(trigger.minutes >= 1)) {
    throw new DemoHttpError(400, 'Interval must be at least 1 minute.');
  }
  const previous = automations.get(id);
  return {
    id,
    name: input.name.trim(),
    description: input.description,
    enabled: input.enabled ?? true,
    trigger,
    prompt: input.prompt,
    agent: input.agent || undefined,
    engine: input.engine,
    servers: input.servers ?? [],
    writePolicy: input.writePolicy ?? 'deny',
    timeoutMinutes: Math.max(1, Math.min(600, input.timeoutMinutes ?? 30)),
    concurrency: input.concurrency ?? 'skip',
    webhookUrl: input.webhookUrl?.trim() || undefined,
    lastRunAt: previous?.lastRunAt,
    lastRunId: previous?.lastRunId,
  };
}

const stamp = (at: number): string => {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

const fill = (prompt: string, at: number, lastRunAt?: number): string =>
  prompt
    .replaceAll('{{yesterday}}', day(at - DAY))
    .replaceAll('{{date}}', day(at))
    .replaceAll('{{datetime}}', new Date(at).toISOString())
    .replaceAll('{{lastRunAt}}', lastRunAt ? new Date(lastRunAt).toISOString() : 'the start of the sprint');

// ---------- scripted transcripts ----------

const ERROR_GROUPS = [
  { service: 'payments-api', message: 'TimeoutException: card processor did not answer within 15s (POST /captures)', count: 214, first: '02:14', last: '23:51', cause: 'Processor latency spikes during the 02:00 settlement batch; the HTTP client keeps the default 15 s timeout and no retry.', fix: 'Retry captures idempotently with the existing Idempotency-Key and raise the timeout to 30 s for /captures only.' },
  { service: 'invoice-worker', message: 'PdfRenderException: font "NotoSans-Bold" not found for locale fr-CA', count: 37, first: '09:02', last: '17:45', cause: 'The new locale templates (AB#48237) reference a font missing from the renderer image.', fix: 'Add the Noto Sans family to the invoice-pdf-renderer image and fall back to the default font instead of failing.' },
  { service: 'billing-bff', message: 'NullReferenceException in CustomerLanguageMapper.Map', count: 12, first: '14:20', last: '16:03', cause: 'Customers created before 2021 have no preferred language.', fix: 'Default to the account country language when PreferredLanguage is null.' },
  { service: 'customer-portal', message: 'ChunkLoadError: Loading chunk refund-dialog failed', count: 6, first: '11:37', last: '11:52', cause: 'Clients still on the previous build during the 11:35 rollout.', fix: 'None needed; consider a reload prompt on chunk errors.' },
];

function errorSummary(from: number): string {
  const rows = ERROR_GROUPS.map((g) => `| ${g.service} | ${g.message} | ${g.count} | ${g.first} | ${g.last} |`).join('\n');
  const details = ERROR_GROUPS.map((g, i) => `**${i + 1}. ${g.service}: ${g.message}** (${g.count})\n- Likely cause: ${g.cause}\n- Suggested fix: ${g.fix}`).join('\n\n');
  const csv = ['service,message,count,first,last', ...ERROR_GROUPS.map((g) => `${g.service},"${g.message}",${g.count},${g.first},${g.last}`)].join('\n');
  return `## Production errors, ${day(from - DAY)}\n\n${ERROR_GROUPS.reduce((n, g) => n + g.count, 0)} errors in ${ERROR_GROUPS.length} groups across ${new Set(ERROR_GROUPS.map((g) => g.service)).size} services. The payments-api timeouts are the only group trending up (+38% vs. the previous day).\n\n| Service | Error | Count | First | Last |\n|---|---|---:|---|---|\n${rows}\n\n${details}\n\n\`\`\`csv\n${csv}\n\`\`\``;
}

function standupNotes(): string {
  return `## Standup notes, ${TEAM} (${SPRINT.name})

**${ME.name}**
- Merged [payments-api #412](${prUrl('payments-api', 412)}) (POST /refunds); release v2.14.0 to staging is approved and ready to merge.
- [AB#${TASKS.retryPolicy.id}](${wiUrl(TASKS.retryPolicy.id)}) ${TASKS.retryPolicy.title}: PR #419 in review.

**${PRIYA.name}**
- [AB#${TASKS.invoiceBff.id}](${wiUrl(TASKS.invoiceBff.id)}) deployed to staging (billing-bff v3.2.0).
- invoice-worker v1.9.0 to production waits for the sign-off of ${SOFIA.name} and ${HANNAH.name}.

**${MARCUS.name}**
- Reviewed and approved the payments-api release PR.
- Investigating the capture timeouts from last night's error summary.

**${DIEGO.name}**
- [AB#${TASKS.refundUi.id}](${wiUrl(TASKS.refundUi.id)}) ${TASKS.refundUi.title}: merged, waiting for staging.

**Blocked / attention**
- [AB#${STORIES.refunds.id}](${wiUrl(STORIES.refunds.id)}) needs its technical test before the FA test (${PO.name} asked for Thursday).`;
}

function errorScript(from: number, webhook?: string): Step[] {
  return [
    { think: `Yesterday is ${day(from - DAY)}. I will query Datadog for env:prd errors in that window, group them by service and message, then look at a sample of each group for the cause.` },
    { progress: 'Querying Datadog', done: 0, total: 3 },
    { tool: 'datadog-search_datadog_logs', category: 'mcp', detail: `query: "env:prd status:error", from: ${day(from - DAY)}T00:00:00Z, to: ${day(from)}T00:00:00Z`, output: '269 logs (page 1/3)', ms: 1600 },
    { tool: 'datadog-aggregate_events', category: 'mcp', detail: 'group_by: [service, @error.message], compute: count, min(timestamp), max(timestamp)', output: '4 groups', ms: 1300 },
    { progress: 'Reading samples', done: 1, total: 3 },
    { tool: 'datadog-get_datadog_trace', category: 'mcp', detail: 'trace_id: 6b1f0c2a9e47d311 (payments-api POST /captures)', output: 'span card-processor.capture 15003 ms, http.status_code: 504', ms: 1100 },
    { think: 'The capture timeouts cluster around the settlement batch at 02:00 and again in the evening peak. The invoice-worker font error started with the locale templates release.' },
    { tool: 'datadog-search_datadog_logs', category: 'mcp', detail: 'query: "service:invoice-worker PdfRenderException", limit: 5', output: '5 logs, all locale fr-CA or de-DE', ms: 900 },
    { progress: 'Writing the summary', done: 2, total: 3 },
    { say: errorSummary(from) },
    { meta: { summary: `${ERROR_GROUPS.reduce((n, g) => n + g.count, 0)} prd errors in ${ERROR_GROUPS.length} groups; payments-api capture timeouts trending up.` } },
    ...(webhook ? [{ tool: 'Post to Teams webhook', category: 'http', detail: `POST ${webhook}`, output: '200 OK', ms: 700 } satisfies Step] : []),
    { progress: 'Done', done: 3, total: 3 },
  ];
}

function standupScript(): Step[] {
  return [
    { think: `Listing the ${SPRINT.name} work items of ${AREA_PATH} changed since the last run, then the pull requests of the team repositories.` },
    { tool: 'ado-wit_query', category: 'mcp', detail: `[System.IterationPath] = '${SPRINT.path}' AND [System.ChangedDate] >= @Today - 1`, output: '9 work items', ms: 1200 },
    { tool: 'github-search_pull_requests', category: 'mcp', detail: 'org:contoso-dev updated:>=yesterday', output: '6 pull requests', ms: 1100 },
    { say: standupNotes() },
    { meta: { summary: '9 work items and 6 pull requests changed; 1 production release waits for sign-off.' } },
  ];
}

function connectivityScript(): Step[] {
  const servers = ['payments-db-dev', 'payments-db-stg', 'payments-db-prd', 'ledger-db-stg'];
  return [
    { think: 'Calling list_databases once on every database MCP server.' },
    ...servers.map((s, i) => ({ tool: `${s}-list_databases`, category: 'mcp', detail: '{}', output: i === 3 ? 'error: connect ETIMEDOUT 10.42.8.15:5432' : `${3 + i} databases`, ms: 600 + i * 150, fail: i === 3 }) satisfies Step),
    {
      say: `| Server | Result |\n|---|---|\n${servers.map((s, i) => `| ${s} | ${i === 3 ? '❌ connect ETIMEDOUT 10.42.8.15:5432 (the stg VPN route may be down)' : '✅ ok'} |`).join('\n')}\n\n3 of 4 servers answer. **ledger-db-stg** times out: check the private endpoint or the VPN route of the staging subnet.`,
    },
    { meta: { summary: '3/4 database servers reachable; ledger-db-stg times out.' } },
  ];
}

function releaseNotesScript(): Step[] {
  return [
    { think: 'Collecting the merged pull requests of the payments repositories since the last production tag, then grouping them by user story.' },
    { tool: 'github-list_pull_requests', category: 'mcp', detail: 'repo: payments-api, state: closed, base: main', output: '5 merged since v2.13.1', ms: 1000 },
    { tool: 'ado-wit_work_item', category: 'mcp', detail: `ids: [${STORIES.refunds.id}, ${STORIES.retries.id}]`, output: '2 user stories', ms: 800 },
    {
      say: `## payments-api v2.14.0 release notes (draft)\n\n### New\n- **Partial refunds for card payments** ([AB#${STORIES.refunds.id}](${wiUrl(STORIES.refunds.id)})): \`POST /refunds\` accepts an amount up to the captured total, validated per currency.\n\n### Improved\n- Webhook deliveries retry with exponential backoff (in review, not part of this release).\n\n### Fixed\n- Captures no longer double-post when the processor answers after the timeout.\n\nServices: ${SERVICES.filter((s) => s.startsWith('payments')).join(', ')}.`,
    },
    { meta: { summary: 'Draft release notes for payments-api v2.14.0.' } },
  ];
}

function scriptFor(a: Saved, at = Date.now()): Step[] {
  if (/error summary/i.test(a.name)) {
    return errorScript(at, a.webhookUrl);
  }
  if (/standup/i.test(a.name)) {
    return standupScript();
  }
  if (/connectivity/i.test(a.name)) {
    return connectivityScript();
  }
  if (/release notes/i.test(a.name)) {
    return releaseNotesScript();
  }
  return [
    { think: 'Reading the instructions and the MCP servers available to this automation.' },
    { tool: 'ado-wit_query', category: 'mcp', detail: `[System.AreaPath] UNDER '${AREA_PATH}'`, output: '14 work items', ms: 900 },
    { say: `Done. In demo mode the agent is simulated; with a real engine it follows these instructions:\n\n> ${a.prompt.split('\n')[0].slice(0, 300)}` },
  ];
}

/** Turns a script into a finished transcript, for the seeded history. */
function transcriptOf(prompt: string, script: Step[]): Transcript {
  const out: Transcript = [{ role: 'user', text: prompt }];
  for (const s of script) {
    if ('say' in s) {
      out.push({ role: 'agent', text: s.say });
    } else if ('think' in s) {
      out.push({ role: 'thought', text: s.think });
    } else if ('tool' in s) {
      out.push({ role: 'tool', text: '', tool: { id: newId('tool'), title: s.tool, category: s.category ?? 'tool', status: s.fail ? 'failed' : 'completed', detail: s.detail, output: s.output, startedAt: 0 } });
    }
  }
  return out;
}

// ---------- seed ----------

function seedHistory(a: Saved, ats: number[], status = 'done'): void {
  for (const at of ats.sort((x, y) => x - y)) {
    const script = scriptFor(a, at);
    const summary = script.map((s) => ('meta' in s ? s.meta.summary : undefined)).find(Boolean);
    const snap = seedRun({
      kind: 'automation',
      title: `${a.name} - ${stamp(at)}`,
      status,
      at,
      meta: { automationId: a.id, servers: a.servers, summary, endedAt: at },
      transcript: transcriptOf(fill(a.prompt, at, a.lastRunAt), script),
    });
    a.lastRunAt = at - 3 * MINUTE;
    a.lastRunId = snap.id;
  }
}

/** The last time a weekday cron at `hour:minute` fired. */
function lastWeekday(hour: number, minute: number, back = 0): number {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() > Date.now()) {
    d.setDate(d.getDate() - 1);
  }
  const weekend = (): boolean => d.getDay() === 0 || d.getDay() === 6;
  while (weekend()) {
    d.setDate(d.getDate() - 1);
  }
  for (let i = 0; i < back; i++) {
    do {
      d.setDate(d.getDate() - 1);
    } while (weekend());
  }
  return d.getTime() + 3 * MINUTE;
}

function seedAll(): void {
  const add = (a: Omit<Saved, 'id'>, id: string): Saved => {
    const saved = { ...a, id };
    automations.set(id, saved);
    return saved;
  };
  const errors = add({ ...TEMPLATES[0], enabled: true, trigger: { type: 'cron', expr: '0 8 * * 1-5', timezone: TZ }, servers: ['datadog'], webhookUrl: TEAMS_WEBHOOK }, 'auto-prd-errors');
  seedHistory(errors, [lastWeekday(8, 0, 2), lastWeekday(8, 0, 1), lastWeekday(8, 0)]);

  const standup = add({ ...TEMPLATES[1], enabled: true, trigger: { type: 'cron', expr: '30 8 * * 1-5', timezone: TZ }, servers: ['ado', 'github'], webhookUrl: TEAMS_WEBHOOK }, 'auto-standup');
  seedHistory(standup, [lastWeekday(8, 30, 1), lastWeekday(8, 30)]);

  const connectivity = add({ ...TEMPLATES[2], enabled: true, trigger: { type: 'interval', minutes: 240 } }, 'auto-mcp-check');
  seedHistory(connectivity, [ago(9 * HOUR), ago(5 * HOUR), ago(HOUR + 12 * MINUTE)]);

  const notes = add(
    {
      name: 'Release notes draft',
      description: 'Draft customer-facing release notes from the merged PRs since the last production tag.',
      enabled: true,
      trigger: { type: 'manual' },
      prompt:
        'Using the GitHub and Azure DevOps MCP servers, list the pull requests merged into payments-api since the last production tag, group them by user story and write short customer-facing release notes (New, Improved, Fixed). Do not mention internal ticket numbers in the text.',
      servers: ['github', 'ado'],
      writePolicy: 'deny',
      timeoutMinutes: 15,
      concurrency: 'skip',
    },
    'auto-release-notes',
  );
  seedHistory(notes, [ago(3 * DAY + 2 * HOUR)]);

  add(
    {
      name: 'Stale pull request nudge',
      description: 'Comment on team PRs without review activity for two working days.',
      enabled: false,
      trigger: { type: 'cron', expr: '0 14 * * 1-5', timezone: TZ },
      prompt:
        'Using the GitHub MCP server, find open pull requests in the contoso-dev payments repositories with no review or commit in the last 2 working days. For each one, add a friendly comment asking the requested reviewers for a look, and list them in your answer.',
      servers: ['github'],
      writePolicy: 'ask',
      timeoutMinutes: 10,
      concurrency: 'skip',
    },
    'auto-stale-prs',
  );
}

seedAll();
setTreeSources({ automations: () => Object.fromEntries([...automations.values()].map((a) => [a.id, a.name])) });

// ---------- endpoints ----------

route('GET', '/api/automations', () => [...automations.values()].map(view));
route('GET', '/api/automation-templates', () => TEMPLATES);

route('POST', '/api/automations', (req) => {
  const a = validate(req.body as Partial<Automation>, newId('auto'));
  automations.set(a.id, a);
  emit('automation', { id: a.id });
  return view(a);
});

route('PUT', '/api/automations/:id', (req) => {
  if (!automations.has(req.params.id)) {
    throw new DemoHttpError(404, 'Automation not found');
  }
  const a = validate(req.body as Partial<Automation>, req.params.id);
  automations.set(a.id, a);
  emit('automation', { id: a.id });
  return view(a);
});

route('DELETE', '/api/automations/:id', (req) => {
  automations.delete(req.params.id);
  emit('automation', { id: req.params.id, deleted: true });
  return { ok: true };
});

route('POST', '/api/automations/:id/run', (req) => {
  const a = automations.get(req.params.id);
  if (!a) {
    throw new DemoHttpError(500, 'Automation not found');
  }
  const last = a.lastRunId ? getRun(a.lastRunId) : undefined;
  if (last && ['queued', 'running', 'needsInput'].includes(last.status)) {
    return last;
  }
  const snap = startRun({
    kind: 'automation',
    title: `${a.name} - ${stamp(Date.now())}`,
    meta: { automationId: a.id, servers: a.servers.length ? a.servers : ['datadog', 'ado', 'github'], agent: a.agent },
    prompt: fill(a.prompt, Date.now(), a.lastRunAt),
    script: scriptFor(a),
  });
  a.lastRunAt = Date.now();
  a.lastRunId = snap.id;
  emit('automation', { id: a.id });
  return snap;
});
