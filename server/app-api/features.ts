import type { ApiRoute } from './catalog.js';

export type ApiKind = 'read' | 'write' | 'delete' | 'blocked';

/** A feature area of the app: its page, what it does and the /api prefixes that belong to it. */
export interface Feature {
  id: string;
  title: string;
  summary: string;
  /** App pages (hash paths) of the feature; `:id` stands for an id from the API. */
  pages: string[];
  prefixes: string[];
  notes?: string;
}

const E2E_TEST_FORMAT = [
  'Test body: { name, description?, tags?: string[], workItem?: { id, title? } (the task or story it tests), story?: { id }, vars?: [{ key, value }] (inputs with defaults), steps: Step[], settings?: { stopOnFailure?, defaultTimeoutSec?, browser?: { headless?, ignoreHttpsErrors?, channel?: "auto"|"chromium"|"msedge" } } }.',
  'Step: { type, title, config, assertions?: [{ path, op, expected?, label? }], extract?: [{ name, path, regex? }], retry?: { attempts, intervalSec }, timeoutSec?, continueOnFail?, alwaysRun?, notes? }.',
  'type and config: http { method, url, query: [{key,value}], headers: [{key,value}], body: { mode: "none"|"json"|"text"|"form", text }, auth: { type: "none"|"bearer"|"basic", token?, username?, password? } };',
  'browser { action: navigate|login|click|fill|select|check|uncheck|press|hover|wait|waitUrl|read|screenshot|evaluate, url?, selector?, value?, key?, script?, doneUrl?, doneSelector? };',
  'mcp { server, tool, args (JSON text) }; rabbit-publish { connectionId, vhost, exchange, routingKey, payload, headers (JSON text), contentType }; rabbit-expect { connectionId, vhost, queue, where: assertions };',
  'command { command, cwd? }; wait { seconds }; set { vars: [{key,value}] }; manual { instructions } (a person decides pass/fail).',
  'Assertion ops: eq, neq, contains, not_contains, matches, exists, not_exists, gt, gte, lt, lte. Paths point into the step output: status, headers.<name>, body.items[0].id, text.',
  'Templates: {{ name }} reads a test var, an environment var, an extracted value or a dynamic variable (GET /api/e2e/meta lists them, with the MCP servers and RabbitMQ connections steps can use).',
].join(' ');

export const FEATURES: Feature[] = [
  {
    id: 'chat',
    title: 'Chats and agent runs',
    summary:
      'Investigation chats and every agent run (implement, test, review, subtask, automation, monitoring): transcripts, messages, stop, restart, fork, archive.',
    pages: ['/investigate', '/investigate/:id', '/runs', '/runs/:id'],
    prefixes: ['/api/chat', '/api/runs', '/api/models', '/api/usage', '/api/pr-labels'],
    notes: 'A chat run opens at /investigate/:id, other runs at /runs/:id.',
  },
  {
    id: 'workitems',
    title: 'Work items',
    summary:
      'Sprint and backlog of the configured boards (Azure DevOps, Jira, GitHub, GitLab, Linear, Trello, ClickUp, Asana, monday.com): state and assignee changes, new tasks, and the agent runs started from a work item (implement, technical/FA test, subtask, sprint estimate).',
    pages: ['/workitems'],
    prefixes: ['/api/workitems', '/api/areas', '/api/boards', '/api/people'],
    notes: '`area` is the name of an area configured in Settings (GET /api/settings lists them; omitted = the active area).',
  },
  {
    id: 'flows',
    title: 'Flows',
    summary:
      'Multi-step pipelines for a user story (implement, review, test, publish, merge...) built from templates, or adopted from an existing pull request; pause, resume, stop and per-step actions.',
    pages: ['/flows', '/flows/:id'],
    prefixes: ['/api/flows'],
  },
  {
    id: 'e2e',
    title: 'End-to-end tests',
    summary:
      'Design, import, run and inspect end-to-end tests (HTTP, browser, MCP, RabbitMQ, command, manual steps) against named environments; runs keep evidence and can be posted on the work item.',
    pages: ['/e2e', '/e2e/tests/:id', '/e2e/runs', '/e2e/runs/:id', '/e2e/environments', '/e2e/workitem/:id'],
    prefixes: ['/api/e2e'],
    notes: E2E_TEST_FORMAT,
  },
  {
    id: 'compare',
    title: 'Model comparison',
    summary:
      'Runs one task (a work item, a question, a prompt) with several engines and models, in parallel or one after another within what the machine can take, and compares cost, tokens, time, code quality and accuracy side by side.',
    pages: ['/compare', '/compare/:id'],
    prefixes: ['/api/compare'],
    notes:
      'Check POST /api/compare/capacity first: it says whether the machine can run the candidates at once (ok, warn, block) and what is advised. A warn needs force: true to start.',
  },
  {
    id: 'deployments',
    title: 'Deployments',
    summary: 'Releases of components to stg or prd: analyze what a work item needs, start, track, merge, cancel, and the release announcement.',
    pages: ['/deployments', '/deployments/:id', '/settings/deployments'],
    prefixes: ['/api/deploy', '/api/releases'],
  },
  {
    id: 'monitoring',
    title: 'Monitoring',
    summary:
      'Daily monitoring reports (Datadog errors, Snyk, Dependabot) run by an agent, their configuration and instructions, services health, and delegating a finding to a fix run.',
    pages: ['/monitoring', '/monitoring/:id', '/monitoring/services'],
    prefixes: ['/api/monitoring'],
  },
  {
    id: 'dependabot',
    title: 'Dependabot',
    summary: 'Open Dependabot pull requests of the watched repositories and their auto-merge configuration.',
    pages: ['/dependabot'],
    prefixes: ['/api/dependabot'],
  },
  {
    id: 'reviews',
    title: 'Review requests',
    summary: 'Pull requests waiting for the review of the user or their teams, and the watch configuration.',
    pages: ['/settings/reviews'],
    prefixes: ['/api/reviews'],
  },
  {
    id: 'automations',
    title: 'Automations',
    summary: 'Scheduled or webhook agent jobs: create from templates, edit, enable, run now.',
    pages: ['/automations'],
    prefixes: ['/api/automations', '/api/automation-templates'],
    notes:
      'Automation body: { name, description?, enabled, trigger: { type: "cron", expr, timezone? } | { type: "interval", minutes } | { type: "manual" }, prompt, agent?, engine?, servers: string[], writePolicy: "deny"|"ask"|"allow", timeoutMinutes, concurrency: "skip"|"queue" }. GET /api/automation-templates shows complete examples.',
  },
  {
    id: 'rabbitmq',
    title: 'RabbitMQ',
    summary: 'RabbitMQ connections: browse vhosts, queues and exchanges, tap a queue to see its messages, publish a message.',
    pages: ['/rabbitmq'],
    prefixes: ['/api/rabbitmq'],
  },
  {
    id: 'mcp',
    title: 'MCP servers',
    summary: 'MCP servers the agents use: add from the catalog or import, edit, enable, reconnect, OAuth sign-in, list and call tools.',
    pages: ['/mcp'],
    prefixes: ['/api/mcp'],
  },
  {
    id: 'library',
    title: 'Agents and skills',
    summary: 'Agent and skill files the agents run with: list, read, write, delete, import and export.',
    pages: ['/library'],
    prefixes: ['/api/library'],
  },
  {
    id: 'audit',
    title: 'Audit',
    summary: 'Every MCP and app tool call made by agents and the UI.',
    pages: ['/audit'],
    prefixes: ['/api/audit'],
  },
  {
    id: 'settings',
    title: 'Settings and sign-ins',
    summary:
      'Engines and models, work tracking boards, repositories, git identity, permission level, vendor portals, sign-ins (GitHub, Azure, AWS, Windows), configuration export and import.',
    pages: [
      '/settings',
      '/settings/general',
      '/settings/accounts',
      '/settings/azure-devops',
      '/settings/repositories',
      '/settings/share',
      '/settings/portals',
      '/settings/notifications',
      '/settings/chat',
    ],
    prefixes: [
      '/api/settings',
      '/api/engines',
      '/api/github',
      '/api/portals',
      '/api/signins',
      '/api/consoles',
      '/api/setup',
      '/api/notifications',
      '/api/team-chat',
      '/api/config',
    ],
    notes: 'PUT /api/settings changes only the fields given. Secrets come back masked.',
  },
  {
    id: 'app',
    title: 'App and updates',
    summary: 'Version, health and app updates.',
    pages: [],
    prefixes: ['/api/update', '/api/health', '/api/events', '/api/auth'],
  },
];

/** Body and query of the endpoints whose input is not obvious from the path. */
export const HINTS: Record<string, string> = {
  'POST /api/chat': 'Starts a new chat. Body { message, servers?: string[], environment?: "dev"|"stg"|"prd"|"local", model? }.',
  'GET /api/runs': 'Query limit?, kind? (chat, implement, test, review, subtask, automation, monitoring...).',
  'POST /api/runs/:id/message': 'Body { text }: a message to a run that waits for input, or the next message of a chat.',
  'POST /api/runs/:id/settings': 'Body { model?, effort?, servers?, environment? } for a chat, applied from its next message.',
  'POST /api/runs/archive': 'Body { ids: string[], archived?: boolean }.',
  'GET /api/workitems': 'Query area?, view? ("sprint" default or "backlog"), iteration?, refresh?=1. Items carry the actions allowed on them.',
  'GET /api/workitems/search': 'Query q (text or id), area?.',
  'GET /api/workitems/states': 'Query type (work item type), area?.',
  'PUT /api/workitems/:id/state': 'Body { state, area? }.',
  'POST /api/boards/check':
    'Tests a board before or after it is saved. Body { board: { provider, organization, project, team? } }; returns what it found (sprints, item types, task states).',
  'PUT /api/workitems/:id/assignee': 'Body { assignee (email or display name, empty to unassign), area? }.',
  'POST /api/workitems/:id/tasks': 'Creates a task under a story or bug. Body { title, area?, assignToMe? (default true) }.',
  'POST /api/workitems/:id/implement':
    'Starts an implement run (code, review, commit) on a task. Body { repo (a repository name from GET /api/settings), mode?: "container"|"local"|"vscode", model?, area? }.',
  'POST /api/workitems/:id/test':
    'Starts a technical (dev), FA (staging) or local test run. Body { environment: "dev"|"staging"|"local", repo? (required for local), area? }.',
  'POST /api/workitems/:id/subtask': 'Starts a run that splits a story into tasks with you. Body { instructions?, area? }.',
  'POST /api/workitems/sprint-estimate': 'Estimates the sprint. Body { area?, iteration? }.',
  'GET /api/workitems/deploy-suggestions': 'Query env ("stg"|"prd"), area?.',
  'GET /api/workitems/:id/deploy-task': 'Query env ("stg"|"prd"), area?.',
  'GET /api/people': 'Query q (at least 2 characters), area? or organization?.',
  'PUT /api/areas/:name/sign-off': 'Body { signOff: list of sign-off people }.',
  'POST /api/compare':
    'Starts a comparison. Body { task: { kind: "implement"|"investigate"|"custom", title, prompt, repo? (required unless investigate), workItem?: { id, area? } (the text is read from the tracker), servers?: read-only MCP servers (investigate), setupCommand? (npm ci...), verifyCommand? (tests run in a clean copy of each result), acceptance?: { path, content, command } (hidden test) }, candidates: [{ engine, model?, effort?, workflow?: "none"|"speckit"|"openspec", label?, price?: { inputPerM, outputPerM } }] (2 to 12; API engines only for investigate), strategy?: "auto"|"parallel"|"sequential", concurrency?, force?, judge?: { engine, model?, passes? }, timeoutMinutes? }.',
  'POST /api/compare/capacity':
    'Body { taskKind, candidates: [{ engine }], strategy?, concurrency? }: whether the machine can run them at once, with the reasons.',
  'POST /api/compare/:id/candidates/:cid/rating': 'Body { stars: 0 to 5 (0 clears), note? }.',
  'POST /api/compare/:id/winner': 'Body { candidateId } (empty to clear).',
  'POST /api/compare/:id/judge': 'Re-scores the results. Body { judge?: { engine, model? } }.',
  'GET /api/compare/:id/candidates/:cid/files/:name': 'name: patch, answer, verify or events (plain text).',
  'POST /api/flows':
    'Starts a flow. Body { area, story: { id, title, url? }, tasks: [{ id, title, repo }], templateId? (GET /api/flows/templates) or steps?: [{ kind, scope }], model?, autopilot?, autoMerge?, prMode?: "single"|"per-task" }. GET /api/flows/stories lists stories with their tasks.',
  'POST /api/flows/pull-request': 'Adopts an existing pull request into a flow. Body { url, autopilot? (default true), autoMerge?, model? }.',
  'PUT /api/flows/:id/tasks': 'Body { tasks: [{ id, title, repo }], prMode? }.',
  'PATCH /api/flows/:id': 'Body { autopilot?, autoMerge? }.',
  'POST /api/flows/:id/steps/:stepId/:action': 'action: skip, retry, remove, continue, merge or set-pr (body { value: PR URL }).',
  'POST /api/flows/:id/steps/:stepId/findings': 'Body { decisions: [{ id, action: "fix"|"accept", reason? }], repo? }.',
  'PUT /api/flows/templates': 'Body { id?, name, steps: [{ kind, scope }] } (kinds from GET /api/flows/templates).',
  'GET /api/e2e/tests': 'Query workItem? (id): the tests of a story or task.',
  'POST /api/e2e/tests': 'Creates a test (see the feature notes for the format). Returns it with its id; open it at /e2e/tests/:id.',
  'PUT /api/e2e/tests/:id': 'Replaces the fields given (send the whole steps list when changing steps; GET the test first).',
  'POST /api/e2e/tests/import': 'Body { format: "orrery-e2e-test", test } as produced by GET /api/e2e/tests/:id/definition.',
  'POST /api/e2e/tests/:id/run':
    'Body { envId (GET /api/e2e/environments), inputs?: { var: value }, only?: stepIds, fromStepId?, seedFromRunId? }. Returns the run; follow it with GET /api/e2e/runs/:id.',
  'POST /api/e2e/workitems/:id/run':
    'Runs every test of a story. Body { environment: "dev"|"staging", workItem?: { id, title } (the test task that keeps the evidence) }.',
  'GET /api/e2e/runs': 'Query testId?, workItem?, limit?.',
  'POST /api/e2e/runs/:id/steps/:stepId/decision': 'Decides a manual step. Body { passed: boolean, note? }.',
  'POST /api/e2e/runs/:id/comment': 'Posts the run result as a comment on its work item.',
  'GET /api/e2e/runs/:id/export': 'Query format: html, md, json, junit or zip.',
  'POST /api/e2e/parse-curl': 'Body { text: a curl command }: returns an http step config.',
  'PUT /api/e2e/environments': 'Body { environments: [{ id?, name, description?, vars: [{ key, value, secret }] }] } (the whole list).',
  'PUT /api/e2e/environments/:id/secrets/:key': 'Body { value }.',
  'POST /api/e2e/recordings': 'Starts a live recording. Body { testId, envId, url }.',
  'GET /api/deploy/analyze': 'Query workItemId, env ("stg"|"prd"): what to deploy for a work item.',
  'GET /api/deploy/components': 'Query env ("stg"|"prd").',
  'GET /api/deploy/inspect': 'Query url (a release started outside the app).',
  'GET /api/releases': 'Query ids (comma separated work item ids), refresh?=1: where each one is released.',
  'POST /api/deploy': 'Starts a deployment. Body { env: "stg"|"prd", component, workItemId?, workItemTitle?, taskTag?, repo?, area?, remember? }.',
  'POST /api/deploy/watch': 'Tracks a release started outside the app. Body { url, workItemId?, workItemTitle?, area? }.',
  'POST /api/deploy/:id/merge': 'Body { bypass? (merge despite failing policies) }.',
  'PUT /api/deploy/:id/announcement': 'Body { title?, text? }: holds the announcement for editing.',
  'POST /api/deploy/:id/announcement/send': 'Body { title?, text? }.',
  'POST /api/monitoring/run': 'Starts a monitoring report now (returns the active one if a run is in progress). Body { force? }.',
  'GET /api/monitoring/reports': 'Query limit?.',
  'GET /api/monitoring/services': 'Query range? (e.g. 1h, 1d, 7d), refresh?=1.',
  'GET /api/monitoring/reports/:id/export': 'Query format: md, html, json, csv, dependabot-csv, snyk-csv or confluence.',
  'POST /api/monitoring/reports/:id/continue': 'Body { force? }.',
  'POST /api/monitoring/reports/:id/findings/:fid/fix': 'Delegates a finding to a fix run. Body { repo? }.',
  'PUT /api/monitoring/instructions': 'Body { template } (omit to go back to the built-in one).',
  'POST /api/monitoring/instructions/preview': 'Body { template }.',
  'POST /api/dependabot/check': 'Body { start? (also start the merges) }.',
  'POST /api/reviews/ignore': 'Body { urls: string[], ignored? (default true) }.',
  'GET /api/reviews/members': 'Query teams (comma separated).',
  'POST /api/automations': 'Creates an automation (see the feature notes).',
  'POST /api/automations/:id/run': 'Runs the automation now; returns its run.',
  'GET /api/rabbitmq/connections/:id/queues': 'Query vhost.',
  'GET /api/rabbitmq/connections/:id/exchanges': 'Query vhost.',
  'GET /api/rabbitmq/connections/:id/tap': 'Query vhost, queue: the messages seen by the tap.',
  'POST /api/rabbitmq/connections/:id/tap/start': 'Body { vhost, queue }.',
  'POST /api/rabbitmq/connections/:id/publish': 'Body { vhost, exchange, routingKey, payload, contentType?, headers? }.',
  'POST /api/mcp/:name/call': 'Body { tool, args? }. The chat can also call the servers it was given directly.',
  'POST /api/mcp/:name/enabled': 'Body { enabled }.',
  'POST /api/mcp/from-catalog': 'Body { catalogId (GET /api/mcp-catalog), name?, values? }.',
  'GET /api/library/file': 'Query path.',
  'PUT /api/library/file': 'Body { path, content }.',
  'DELETE /api/library/file': 'Query path.',
  'GET /api/audit': 'Query server? ("app" for the app actions of chats), limit?.',
  'PUT /api/settings':
    'Body with any of { engine, areas, activeArea, repos, git: { userName, userEmail }, branchPrefix, maxReviewCycles, permissionLevel: "strict"|"balanced"|"autonomous" }.',
  'PUT /api/team-chat/channels':
    'Replaces the team chat channels. Body { channels: [{ id, name, kind: "slack"|"teams"|"discord"|"webhook" (any JSON webhook), events: notification kinds, enabled }], urls?: { [id]: webhook URL } }; a stored URL is kept unless sent.',
  'POST /api/team-chat/channels/:id/test': 'Posts a test message to a saved channel; returns { ok, message }.',
  'POST /api/engines/:id/check': 'Validates the connection of a saved engine (signed in or key accepted) and returns its models and default model.',
  'POST /api/config/export': 'Body { sections?, includeSecrets?, password? (required with secrets) }.',
};

/** Endpoints the chat must not call: they belong to the person at the keyboard. */
const BLOCKED: Record<string, string> = {
  'GET /api/events': 'it is the live event stream of the UI',
  'POST /api/runs/:id/permission': 'only the user answers permission requests',
};
const BLOCKED_PREFIXES: [string, string][] = [['/api/auth/', 'sign-in to the app belongs to the user']];

/**
 * Prefixes the chat may read but not change. They run commands, hold credentials or set the rules every run follows,
 * so a prompt injected through a tool result must not be able to reach them, whatever the permission level.
 */
const BLOCKED_CHANGES: [string, string][] = [
  ['/api/signins', 'sign-ins and their credentials belong to the user'],
  ['/api/update', 'updating the app belongs to the user'],
  ['/api/mcp', 'MCP servers run commands, hold credentials and carry the read-only rules'],
  ['/api/settings', 'settings hold the permission level, engines, repositories and tokens'],
  ['/api/library', 'agents and skills are the instructions every run follows'],
  ['/api/portals', 'portals hold credentials'],
  ['/api/team-chat', 'channels hold webhook URLs'],
  ['/api/config/', 'configuration import and export carry secrets'],
  ['/api/automations', 'automations run agents on a schedule with their own write policy'],
];

/** POST endpoints that only compute something. */
const READ_LIKE = new Set([
  'POST /api/compare/capacity',
  'POST /api/e2e/parse-curl',
  'POST /api/monitoring/instructions/preview',
  'POST /api/pr-labels',
  'POST /api/config/validate',
]);

export const routeKey = (r: ApiRoute): string => `${r.method} ${r.url}`;

export function blockedReason(r: ApiRoute): string | undefined {
  const key = routeKey(r);
  const changes = r.method !== 'GET' && !READ_LIKE.has(key) && !/^POST \/api\/automations\/:id\/run$/.test(key);

  return (
    BLOCKED[key] ?? BLOCKED_PREFIXES.find(([p]) => r.url.startsWith(p))?.[1] ?? (changes ? BLOCKED_CHANGES.find(([p]) => r.url.startsWith(p))?.[1] : undefined)
  );
}

export function kindOf(r: ApiRoute): ApiKind {
  if (blockedReason(r)) {
    return 'blocked';
  }
  if (r.method === 'GET' || READ_LIKE.has(routeKey(r))) {
    return 'read';
  }

  return r.method === 'DELETE' ? 'delete' : 'write';
}

export function featureOf(url: string): Feature | undefined {
  let best: { f: Feature; len: number } | undefined;
  for (const f of FEATURES) {
    for (const p of f.prefixes) {
      if (url.startsWith(p) && (!best || p.length > best.len)) {
        best = { f, len: p.length };
      }
    }
  }

  return best?.f;
}

/** Top-level sections of the web UI (`#/<section>/...`). */
export const PAGE_SECTIONS = [
  'investigate',
  'runs',
  'workitems',
  'flows',
  'e2e',
  'compare',
  'deployments',
  'monitoring',
  'dependabot',
  'automations',
  'rabbitmq',
  'mcp',
  'library',
  'audit',
  'settings',
];
