import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { refOf } from '../trackers/common.js';
import type { WorkItem } from '../trackers/types.js';
import type { ReviewResult, TestFinding } from '../engine/types.js';

export type TestEnvironment = 'dev' | 'staging' | 'local';

export interface TestRequest {
  environment: TestEnvironment;
  story?: WorkItem;
  siblings: WorkItem[];
  artifactLinks: { workItemId: number; kind: string; url: string }[];
  repos: { name: string; path: string; remote?: string }[];
  date: string;
  /** Local test only: the repository under test and the latest feature branch checked out for it. */
  local?: { repo: string; repoDir: string; branch?: string; checkoutDir?: string; commit?: string; searched: string[] };
  /** Vendor portal accounts to confirm the results end to end (Settings > Vendor portals). */
  portals?: TestPortal[];
  /** Re-test after a fix cycle: the findings that were fixed and the page of the first test. */
  retest?: { cycle: number; findings: TestFinding[]; pageUrl?: string; fixPrUrl?: string };
}

export interface TestPortal {
  id: string;
  name: string;
  vendor: string;
  instance: string;
  url: string;
  username: string;
  notes: string;
  /** Set when a password is stored: the name to type instead of the value. */
  passwordSecret?: string;
  mfa: boolean;
}

export interface PromptContext {
  workItem: WorkItem;
  branch: string;
  baseBranch: string;
  /** Where the work item lives, for example "Jira project ACME (https://acme.atlassian.net)". */
  trackerContext: string;
  stateAfterPullRequest: string;
  /** Parent story/bug of a task being implemented: holds the requirements and acceptance criteria. */
  parent?: WorkItem;
  /** The branch is shared by the tasks of the story (one pull request at the end). */
  sharedBranch?: boolean;
  test?: TestRequest;
}

function describe(wi: WorkItem): string {
  const lines = [`Work item ${refOf(wi)} (${wi.type}): ${wi.title}`, `State: ${wi.state}`];
  if (wi.areaPath) {
    lines.push(`Area: ${wi.areaPath}`);
  }
  if (wi.iterationPath) {
    lines.push(`Iteration: ${wi.iterationPath}`);
  }
  if (wi.parentId) {
    lines.push(`Parent id: ${wi.parentId}`);
  }
  if (wi.description) {
    lines.push('', 'Description (HTML):', wi.description);
  }
  if (wi.acceptanceCriteria) {
    lines.push('', 'Acceptance criteria (HTML):', wi.acceptanceCriteria);
  }
  return lines.join('\n');
}

export function chatInstructions(
  servers: { name: string; envTag: string; readOnly: boolean; title?: string; catalogId?: string }[],
  environment?: string,
): string {
  return [
    'You are Orrery, helping a developer investigate issues across the dev, staging (stg) and production (prd) environments.',
    'Use the MCP servers below to look at real data (databases, logs, wiki, code, work items) before answering. Do not guess.',
    environment ? `The user is focused on the ${environment} environment: prefer servers tagged ${environment}.` : '',
    'When the user asks for it, you may create, change or delete things (wiki pages, work items, branches, pull requests, deployments, test data). Servers marked read-only below cannot change data. List every change you made at the end of your answer.',
    'You also drive Orrery itself through the `orchestrator` MCP server: `app_features` lists everything the app does (work items and their implement/test runs, flows, end-to-end tests, deployments, monitoring, automations, Dependabot, reviews, RabbitMQ, MCP servers, agents and skills, settings), `app_endpoints` gives the endpoints of one feature, `app_call` calls them like the UI does (the user approves every change), and `app_open_page` shows a page to the user. When the user asks for something the app does (create or run an E2E test, start a flow or a deployment, run an automation...), do it with these tools instead of saying you cannot. Link the app pages you mention as Markdown links to `#/<page>`, e.g. [the run](#/e2e/runs/<id>).',
    'Answer in Markdown. When you produce tabular results or a report, also include them as a ```csv fenced block so the user can download them.',
    'Diagrams go in a ```mermaid fenced block (Mermaid 11). Wrap every node label and edge label in double quotes (e.g. A["x[] ?"] and -->|"POST /a"|) so brackets, braces, pipes and slashes do not break parsing.',
    'Cite where each fact came from (server, query, log link).',
    '',
    'MCP servers available:',
    ...servers.map((s) => `- ${s.name}${s.title && s.title !== s.name ? ` (${s.title})` : ''}: env=${s.envTag}${s.readOnly ? ', read-only' : ''}`),
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function automationInstructions(name: string, writePolicy: string): string {
  return [
    `You are running the scheduled automation "${name}" unattended. The human is not watching.`,
    'Work autonomously with the MCP servers available. Do not guess data you can look up.',
    writePolicy === 'deny'
      ? 'You must not create, change or delete anything; read-only actions only.'
      : 'Only change data when the automation instructions explicitly ask for it.',
    'If something blocks you, call `ask_human` of the `orchestrator` MCP server once with a self-contained question, then end your turn.',
    'When finished, call `report_status` of the `orchestrator` MCP server once with a short summary (and the URL of anything you published).',
    'Put tabular results in ```csv fenced blocks.',
  ].join('\n');
}

/** Every test case of the test page points to its logs (when the logs are in Datadog). */
export const LOGS_LINKS_RULE =
  'When a Datadog MCP server is available, LOGS LINKS ARE MANDATORY on the test page: every test case row has a clickable Datadog link in its Logs column (`<a href="...">logs</a>`), and the Test Overview has one for the whole run. Build each URL with `datadog_logs_link` of the `orchestrator` MCP server (the correlation id you sent as `x-correlation-id`, the service, the env and the UTC time of the call), never by hand. A case with no log line still gets its link; say in Observed that nothing was logged. Before `report_status`, re-fetch the page and check that no row has an empty Logs cell; fix the page first.';

/** The user follows runs live: commands run through `orrery-live` appear in the run's Console tab as they print. */
export const LIVE_CONSOLE =
  "The user watches your work live in the run's Live view: the Console shows every tool call and its output as it happens, and the Browser tab follows the Playwright browser. Run builds, tests, the app and command-line HTTP checks through `orrery-live` so long output streams while it runs (`orrery-live dotnet test`, or one quoted string for shell syntax: `orrery-live 'npm ci && npm test'`). It keeps the exit code and prints the output for you as usual. Quick reads (`ls`, `cat`, `git status`) do not need it.";

export function coderPrompt(ctx: PromptContext): string {
  return [
    'You are the implementer for the work item below. Use the `work-item-intake` skill first, then the `implement-feature` skill.',
    `You are already in a dedicated git worktree on branch \`${ctx.branch}\` (base: \`${ctx.baseBranch}\`). Do not switch branches.`,
    `Before touching the code, work on the latest base: run \`git fetch origin\`, then \`git merge origin/${ctx.baseBranch}\` when the branch is behind it, resolve any conflict, and make sure it builds.`,
    `Commit your work locally with messages prefixed \`${refOf(ctx.workItem)}\`. Do NOT push and do NOT open a pull request yet.`,
    ctx.sharedBranch
      ? 'This branch is shared by the tasks of the story and gets one pull request once they are all coded: commits of earlier tasks are already on it. Build on them, change only what this task needs, and keep the whole branch building and its tests passing.'
      : '',
    LIVE_CONSOLE,
    'If you are blocked or a requirement is ambiguous, call the `ask_human` tool of the `orchestrator` MCP server and end your turn (see `ask-human-when-blocked`).',
    `Work tracker: ${ctx.trackerContext}.`,
    ctx.parent
      ? 'Implement only this task; the parent below gives the requirements and acceptance criteria. Other tasks of the parent are done separately.'
      : '',
    '',
    describe(ctx.workItem),
    ...(ctx.parent ? ['', 'Parent work item:', describe(ctx.parent)] : []),
  ].join('\n');
}

export function reviewerPrompt(ctx: PromptContext, cycle: number): string {
  return [
    `You are the code reviewer (review cycle ${cycle}). Follow the \`code-review\` skill. You are read-only: never modify files.`,
    `Review the diff of branch \`${ctx.branch}\` against \`${ctx.baseBranch}\` for work item ${refOf(ctx.workItem)}: ${ctx.workItem.title}.`,
    ctx.parent
      ? 'Verify the change does what this task asks (in the context of the parent requirements), tests exist and are meaningful, and nothing unrelated changed.'
      : 'Verify the acceptance criteria are met, tests exist and are meaningful, and nothing unrelated changed.',
    'When finished, call `submit_review` of the `orchestrator` MCP server exactly once.',
    '',
    describe(ctx.workItem),
    ...(ctx.parent ? ['', 'Parent work item:', describe(ctx.parent)] : []),
  ].join('\n');
}

export function fixerPrompt(ctx: PromptContext, review: ReviewResult): string {
  return [
    'A reviewer requested changes. Follow the `apply-review-fixes-and-tests` skill: fix every blocker and major finding, address minors when cheap,',
    `update or add tests for each fix, run the test suite, and commit locally (prefix \`${refOf(ctx.workItem)}\`). Do not push yet.`,
    '',
    `Review summary: ${review.summary}`,
    'Findings (JSON):',
    JSON.stringify(review.findings, null, 2),
  ].join('\n');
}

/** Prompt file for VS Code Copilot Chat (agent mode) when the implementation is handed off to the developer. */
export function handoffPrompt(ctx: PromptContext): string {
  return [
    '---',
    'mode: agent',
    `description: Implement ${refOf(ctx.workItem)} ${ctx.workItem.title.replace(/[\r\n]/g, ' ')}`,
    '---',
    '',
    `Implement work item ${refOf(ctx.workItem)} (${ctx.trackerContext}) in this repository.`,
    `You are on branch \`${ctx.branch}\` (base \`${ctx.baseBranch}\`); stay on it.`,
    '1. Read the work item below (and its parent for the requirements and acceptance criteria) and the relevant code. Ask me when a requirement is unclear.',
    '2. Implement the smallest complete change, following the repository conventions and instructions.',
    '3. Add or update tests and run them.',
    `4. Commit with messages prefixed \`${refOf(ctx.workItem)}\`.`,
    `5. When I confirm, push the branch and open a pull request into \`${ctx.baseBranch}\` titled "${refOf(ctx.workItem)} ${ctx.workItem.title.replace(/"/g, "'")}", linked to the work item.`,
    '',
    describe(ctx.workItem),
    ...(ctx.parent ? ['', 'Parent work item:', describe(ctx.parent)] : []),
  ].join('\n');
}

/** Writes the prompt where VS Code finds it (`/name` in Copilot Chat) and keeps it out of git. */
export function writeHandoffPrompt(dir: string, name: string, content: string): void {
  const rel = `.github/prompts/${name}.prompt.md`;
  mkdirSync(path.join(dir, '.github', 'prompts'), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
  const exclude = path.join(dir, '.git', 'info', 'exclude');
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.split(/\r?\n/).includes(rel)) {
    mkdirSync(path.dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${rel}\n`);
  }
}

export function publisherPrompt(ctx: PromptContext): string {
  return [
    'Follow the `open-pr-and-link-wi` skill.',
    `0. Run \`git fetch origin\` and merge \`origin/${ctx.baseBranch}\` into \`${ctx.branch}\` so the pull request has no conflict; resolve conflicts keeping both intents, then build and run the tests again and commit the merge.`,
    `1. Push branch \`${ctx.branch}\` to origin (no force).`,
    `2. Create a pull request into \`${ctx.baseBranch}\` on the repository host (GitHub: \`gh pr create\` or the GitHub MCP server; GitLab: \`glab mr create\`; Azure Repos: the \`tracker\` MCP server)` +
      `. Title: "${refOf(ctx.workItem)} ${ctx.workItem.title}".`,
    `3. Link the pull request to work item ${refOf(ctx.workItem)} (the reference in the title and description links it on most trackers; otherwise add the link with the \`tracker\` MCP server), and add a summary comment on the work item. Do not change its state: Orrery moves it to review now and closes it once the pull request is merged.`,
    '4. Call `report_status` of the `orchestrator` MCP server with the pull request URL.',
  ].join('\n');
}

/** Shared-branch mode: the task's commits go to the story branch; the pull request is opened once all tasks are coded. */
export function pushPrompt(ctx: PromptContext): string {
  return [
    `0. Run \`git fetch origin\` and merge \`origin/${ctx.baseBranch}\` into \`${ctx.branch}\` when it is behind; resolve conflicts, build and run the tests again and commit the merge.`,
    `1. Push branch \`${ctx.branch}\` to origin (no force). Do NOT open a pull request: one pull request is opened for the whole story once every task is coded.`,
    `2. Add a short comment on work item ${ctx.workItem.id} saying what was done and that it is on branch \`${ctx.branch}\`. Do not change its state.`,
    '3. Call `report_status` of the `orchestrator` MCP server with a short summary (no pull request URL).',
  ].join('\n');
}

/** Opens the one pull request of a story whose tasks were coded on a shared branch. */
export function storyPublisherPrompt(ctx: PromptContext, tasks: WorkItem[]): string {
  return [
    `You open the pull request of story ${refOf(ctx.workItem)}. Its tasks were coded one after another on branch \`${ctx.branch}\` (base \`${ctx.baseBranch}\`); you are in a checkout of that branch. Do not change the implementation beyond what the steps below need.`,
    'Follow the `open-pr-and-link-wi` skill.',
    `1. Run \`git fetch origin\`, bring the branch up to date with origin/${ctx.branch}, then merge \`origin/${ctx.baseBranch}\` into it; resolve conflicts keeping the intent of both sides, build and run the tests, and commit the merge. ${LIVE_CONSOLE}`,
    `2. Push \`${ctx.branch}\` to origin (no force).`,
    `3. Create one pull request into \`${ctx.baseBranch}\`` +
      ` titled "${refOf(ctx.workItem)} ${ctx.workItem.title}". In its description, summarize the change and list every task with its reference so each task is linked.`,
    `4. Link the pull request to the story and to each task, and add a summary comment on each task. Do not change the tasks' states: the flow manages them.`,
    '5. Call `report_status` of the `orchestrator` MCP server with the pull request URL.',
    `Work tracker: ${ctx.trackerContext}.`,
    '',
    describe(ctx.workItem),
    '',
    'Tasks on the branch:',
    ...tasks.map((t) => `- ${refOf(t)} (${t.type}, ${t.state || 'no state'}): ${t.title}`),
  ].join('\n');
}

export type TaskingMode = 'interactive' | 'unattended' | 'placeholder';

/** The user's own pre-tasking guidance; it refines the work but never overrides the skill or the rules of the prompt. */
function humanInstructions(text?: string): string {
  return text?.trim()
    ? [
        '',
        'Instructions from the human, given before you started. Take them into account when proposing the tasks; they never override the rules above or the skill:',
        '<human-instructions>',
        text.trim(),
        '</human-instructions>',
      ].join('\n')
    : '';
}

/** User stories: the `story-tasking` skill. The app itself posts the marker comment and removes the Tasking task afterwards. */
export function taskerPrompt(ctx: PromptContext, mode: TaskingMode, placeholder?: { id: number; title: string }, instructions?: string): string {
  const intro: Record<TaskingMode, string> = {
    interactive:
      'You are the tasking agent. Follow the `story-tasking` skill in **interactive** mode for the user story below: read everything first, then show the preview with the `ask_human` tool of the `orchestrator` MCP server and iterate with the human (hours, complexity, split, more information) until they explicitly approve. End your turn after each question.',
    unattended:
      'You are the tasking agent running unattended as part of Estimate sprint. Follow the `story-tasking` skill in **unattended** mode for the user story below: there is no human, so never call `ask_human` and do not wait for approval.',
    placeholder:
      'You are the tasking agent running unattended as part of Estimate sprint. The user story below has no usable description yet, so follow the `story-tasking` skill in **placeholder** mode: create only the placeholder `Implementation` task with its hours. Never call `ask_human`.',
  };
  return [
    intro[mode],
    placeholder
      ? `Task ${placeholder.id} "${placeholder.title}" is the placeholder Orrery created earlier, before the story had a description. Reuse it as the first dev task if it is still New with no Completed hours (skill section 7).`
      : '',
    'Never change the `Tasking` task and never add a comment to the story: Orrery does both when you are done.',
    'Call `report_status` of the `orchestrator` MCP server exactly once at the end with the tasks and hours (or why nothing was created).',
    `Work tracker: ${ctx.trackerContext}.`,
    '',
    describe(ctx.workItem),
    humanInstructions(instructions),
  ]
    .filter(Boolean)
    .join('\n');
}

export function subtaskerPrompt(ctx: PromptContext, resume = false, instructions?: string): string {
  return [
    'You are the subtasking agent. Follow the `split-story-into-tasks` skill to break the story below into as few child Tasks as possible (usually a single Implementation task, never more than three) together with the human.',
    'First read the story, its existing children and the relevant code (read-only). The process tasks (Tasking, Non-Functional Requirements, tests, deploys, Done) already exist: never create them. Then propose the split with hours and discuss it with the human through the `ask_human` tool of the `orchestrator` MCP server; end your turn after each question.',
    'Create the child Tasks in the work tracker only after the human explicitly approves the final split, then set OriginalEstimate and RemainingWork on each, and call `report_status` of the `orchestrator` MCP server exactly once with a summary of the created tasks and hours.',
    ...(resume ? ['The session was restarted: list the existing child tasks first and never create duplicates.'] : []),
    `Work tracker: ${ctx.trackerContext}.`,
    '',
    describe(ctx.workItem),
    humanInstructions(instructions),
  ].join('\n');
}

export function estimatorPrompt(ctx: PromptContext): string {
  return [
    'You are the subtasking agent running unattended as part of sprint pre-tasking. Follow the `split-story-into-tasks` skill in its unattended mode for the story below: there is no human, so never call `ask_human` and do not wait for approval.',
    "Re-list the story's children first. If a child Task other than the process tasks (Tasking, Non-Functional Requirements, tests, deploys, Done) already exists, create nothing.",
    "Otherwise create the implementation Tasks under the story: usually exactly one titled `Implementation`, and 2 or 3 (never more) only when the story clearly has separate deliverables, such as different repositories, owners or environments. Never one task per acceptance criterion. When the tracker has time estimates on tasks (Azure DevOps, Jira, GitLab), set the original and remaining estimate to the same number of hours on each task, together about 2 hours per story point, from the story's story points (read them with the `tracker` MCP server); without story points use 4 hours in total, adjusted for what the description says. Precision does not matter. Trackers without time estimates (GitHub, Linear) get the tasks only.",
    'Call `report_status` of the `orchestrator` MCP server exactly once with the task ids and hours (or why nothing was created).',
    `Work tracker: ${ctx.trackerContext}.`,
    '',
    describe(ctx.workItem),
  ].join('\n');
}

export function resumePrompt(): string {
  return 'The session was interrupted. Inspect `git status` and `git log` in this worktree and continue where you left off.';
}

export interface TestEnvironmentInfo {
  label: string;
  stage: string;
  lines: string[];
}

export const TEST_ENVIRONMENTS: Record<TestEnvironment, TestEnvironmentInfo> = {
  dev: {
    label: 'DEV',
    stage: 'Technical test',
    lines: [
      'Service URLs: find them in the repository settings (appsettings, .env files, Helm values, README) or in earlier test pages.',
      'Logs: the observability MCP server (Datadog, Azure Monitor, CloudWatch, ...) filtered to the dev environment.',
    ],
  },
  staging: {
    label: 'STAGING',
    stage: 'FA test (functional acceptance test after the deployment to staging)',
    lines: [
      'Service URLs: the staging counterparts of the DEV URLs; verify them in the code or settings before use.',
      'Logs: the observability MCP server filtered to the staging environment.',
    ],
  },
  local: {
    label: 'LOCAL',
    stage: 'Local test (the feature branch built and run in this container, before it is merged or deployed)',
    lines: [
      'Tools in this container: bash, curl, git, gh, az (signed in as the user), kubectl, docker (host daemon through the mounted socket), node, the .NET SDK (`dotnet`, with the .NET 8 and 9 runtimes) and the Playwright MCP server.',
      'Hosted logs and wiki pages do not apply: the app runs on this machine and its output is your evidence.',
    ],
  },
};

const LOCAL_PROCEDURE = [
  'Local test procedure (skip the wiki pages, hosted logs and deployed-version steps; understanding the work and designing and judging test cases still apply):',
  '1. Code under test: the feature checkout above. Never check out in the clone itself, and never commit, push or merge. Record the branch and commit you tested.',
  '2. Goal: a black-box, full-integration test. Start the service from the feature checkout with all its dependencies, call it over HTTP with curl (or its UI with Playwright), and let it reach its real external dependencies. Unit tests are not test cases: do not run them instead, and never report them as results. Find how the app starts (README, launchSettings.json, Dockerfile, docker-compose*.yml, appsettings*.json, package scripts).',
  '   a. Toolchain: `dotnet` is installed here; build and run the checkout directly. If `global.json` pins an SDK that is not installed, use the `mcr.microsoft.com/dotnet/sdk:<version>` image instead, mounting only named volumes (the docker socket belongs to the host daemon): `-v orrery-data:/data` with `-w <checkout path>`.',
  "   b. Private NuGet feeds: the Azure Artifacts credential provider is installed and already has a token from the user's Microsoft sign-in, so `dotnet restore` works on its own. Never print tokens. If restore still answers 401/403, the sign-in is missing or expired, or lacks Artifacts access: ask once with `ask_human` (sign in to Microsoft again in the app's Settings > Accounts) and end your turn.",
  '   c. Network: `docker network create ab-test-<id>` and `docker network connect ab-test-<id> $(hostname)` so this container reaches the ones you start by name (no published ports, no host.docker.internal). Start dependencies (PostgreSQL, RabbitMQ, ...) from docker-compose or the settings as throwaway containers on that network with local-only data, and point the app at them with environment variables (ASP.NET: `Section__Key`). Never point the app at shared DEV, staging or production data stores.',
  '   d0. Vendor credentials: use the ones the DEV environment uses, as the agent instructions describe for the repo (secrets file in the repo, DEV Key Vault, DEV refresh tokens read from the DEV database and copied into your local database). This is approved for read-only vendor calls; never use staging or production vendor accounts. A vendor call that creates, changes or deletes data still needs `ask_human` approval naming the fixture. Customer tenants and IDs: past tests, Postman collections, or ask.',
  "   d. Authentication: check how the API validates callers. If it needs bearer tokens, mint them as the agent instructions or the repository describe (the DEV identity provider and a test client; the app's authority setting must point at it), or use a development switch in the code if one exists. Reading DEV secrets for that purpose is allowed; writing to DEV is not.",
  "   e. Start the app in the background in this container (`nohup orrery-live 'dotnet run --no-launch-profile --urls http://127.0.0.1:<free port>' > app.log 2>&1 &`), poll its health or Swagger URL until it answers (read `app.log` when it does not), and fix configuration problems you can fix from settings and environment variables.",
  '3. Test it: derive the cases from the pull request diff and the acceptance criteria, then run them with `curl` in bash or, for UI features, the Playwright MCP server (describe each screenshot in your notes). Print one `API <METHOD> <url> -> <status> <ms>ms` line per request, for example with this helper:',
  '   api() { local m=$1 u=$2; shift 2; local r; r=$(curl -sS -X "$m" -o last-response.json -w "%{http_code}|%{time_total}" -H "x-correlation-id: $(cat /proc/sys/kernel/random/uuid)" "$@" "$u") || r="ERR|0"; echo "API $m ${u%%\\?*} -> ${r%%|*} $(awk -F"|" \'{printf "%d", $2*1000}\' <<<"$r")ms"; }',
  '   Asynchronous endpoints (202 Accepted, result published to the message bus, a callback or a job): the case is not done at 202. Read the publisher code for the exchange and routing key, bind your own queue to it on the local RabbitMQ before the call, then read the message (management API `POST /api/queues/%2F/<queue>/get`) and judge its payload. Prove the vendor call with the app log line of the outbound request (URL and status).',
  "4. Evidence: the app's own console or log output for each request replaces the hosted logs. Keep `results.md` in the working directory (case, expected, observed, PASS/FAIL, log excerpt).",
  '5. Clean up: stop the app process, remove the containers and network you started and remove temporary data. Leave the feature checkout in place.',
  '6. Report with `report_status`: the branch and commit, totals, failures, what could not be tested. Use outcome `blocked` only after you really tried (restore with the feed token, start the dependencies, start the app, get the vendor credentials) and name the exact step that still fails; or when no branch exists. If no case ran end to end over HTTP against the real vendor, the outcome is `blocked`, never `partial` or `passed`.',
];

/** Repeated in every tester turn: the agent instructions are DEV-centric and the agent drifts back to DEV otherwise. */
export function environmentRule(environment: TestEnvironment): string {
  if (environment === 'local') {
    return [
      'ENVIRONMENT LOCK: this is a LOCAL test. The system under test is the feature branch you build and run in this container, nothing else.',
      'Never call the hosted DEV or staging services as the system under test, never check which version is deployed to DEV or staging, never wait for a deployment, and never report "not deployed to DEV" as a blocker or a result.',
      'DEV is only a read-only source of vendor credentials, tokens and test data, as the local procedure says. All your calls go to the app on 127.0.0.1, and every result, blocker and question is about the local run.',
    ].join(' ');
  }
  const label = TEST_ENVIRONMENTS[environment].label;
  const other = environment === 'dev' ? 'staging, production or a local build' : 'DEV, production or a local build';
  return `ENVIRONMENT LOCK: this test runs against ${label} only. Never call or judge ${other}, and never switch environment unless the human explicitly asks in this session.`;
}

function describeTestItem(wi: WorkItem): string {
  return `${refOf(wi)} (${wi.type}, ${wi.state || 'no state'}): ${wi.title}`;
}

export function portalSection(portals: TestPortal[]): string[] {
  return [
    '',
    'End-to-end verification in the vendor portal (configured by the human in Settings > Vendor portals):',
    ...portals.map((p) =>
      [
        `- ${p.name} (portal id \`${p.id}\`): vendor ${p.vendor || '(any)'}${p.instance ? `, instance ${p.instance}` : ''}, sign-in URL ${p.url}, user \`${p.username}\`.`,
        p.passwordSecret
          ? ` Password: in the password field call \`browser_type\` (or \`browser_fill_form\`) with the text exactly \`${p.passwordSecret}\`; the browser server types the stored value and masks it in its output.`
          : ' No password is stored: ask the human with `ask_human` to add it in Settings > Vendor portals.',
        p.mfa ? ` MFA code: call \`portal_mfa_code\` of the \`orchestrator\` MCP server with portal \`${p.id}\` right before typing it.` : '',
        p.notes ? ` Notes: ${p.notes.replace(/\s*\n\s*/g, ' ')}` : '',
      ].join(''),
    ),
    'How to use it:',
    "1. When the work item is about the vendor of a portal above, run the test calls on that portal's instance (for example the UK instance for Microsoft) so the results can be seen in the portal, unless the work item requires another instance.",
    '2. This is a real end-to-end test: for each case that creates, changes or reads vendor data (customer, subscription, order, license, budget, ...), open the portal with the Playwright MCP server after the call, find the object, and confirm the state the API reported (IDs, quantities, status, dates). Re-check after a short wait for asynchronous flows. A case that changes vendor data is PASS only when the portal shows the expected result; a mismatch is FAIL with what the portal showed.',
    '3. Sign in: `browser_navigate` to the sign-in URL, type the user, then the password secret name as above, and the MFA code when asked. MFA by push, SMS or phone, a CAPTCHA, or a locked account: ask the human once with `ask_human` and end your turn. Never try to read, print or store the password or the secrets file, and never type it anywhere other than the password field of that portal.',
    '4. The portal is read-only for you: navigate, search and read only; never click buttons that create, change, cancel or delete anything there.',
    '5. Evidence: per case, record the portal page (URL without tokens), the values seen and the UTC time in Observed and in the evidence; take a screenshot with `browser_take_screenshot` (mask or crop personal data) and describe it in text. Close the browser with `browser_close` when you are done.',
  ];
}

export function describeFindings(findings: TestFinding[]): string[] {
  return findings.map(
    (f) =>
      `- ${f.id} [${f.severity}] ${f.title}${f.expected ? `\n  Expected: ${f.expected}` : ''}${f.actual ? `\n  Actual: ${f.actual}` : ''}${f.evidence ? `\n  Evidence: ${f.evidence}` : ''}`,
  );
}

function retestLines(r: NonNullable<TestRequest['retest']>): string[] {
  return [
    '',
    `RE-TEST ${r.cycle}: a fix was merged${r.fixPrUrl ? ` (${r.fixPrUrl})` : ''} for these findings of the previous run. Run them first, then a short regression of the cases around them; do not redo the whole plan.`,
    r.pageUrl
      ? `Update the existing test page ${r.pageUrl}: add a "Re-test ${r.cycle}" section with the re-run cases and their Logs links; never create a new page. Report that same URL as \`pageUrl\`.`
      : `Add a "Re-test ${r.cycle}" section to the existing test page; never create a new page.`,
    ...describeFindings(r.findings),
  ];
}

export function testerPrompt(ctx: PromptContext, environments: Record<TestEnvironment, TestEnvironmentInfo>, resume = false): string {
  const test = ctx.test;
  if (!test) {
    throw new Error('testerPrompt needs a test request');
  }
  const env = environments[test.environment];
  const links = test.artifactLinks.length
    ? test.artifactLinks.map((l) => `- ${l.workItemId}: ${l.kind} ${l.url}`)
    : ['- none found on the work items; search for pull requests mentioning the work item reference for the task, the story and its siblings'];
  const repos = test.repos.length ? test.repos.map((r) => `- ${r.name}: ${r.path}${r.remote ? ` (${r.remote})` : ''}`) : ['- none cloned'];
  const local = test.local;
  return [
    `You are the technical tester. Follow the \`technical-tester\` agent instructions. Run the ${env.stage} in ${env.label} for the work item below. Today is ${test.date}.`,
    environmentRule(test.environment),
    'This is fire and forget: the human is not watching. Work autonomously end to end and do not stop to ask for things you can discover.',
    'Never guess credentials, tenants, IDs or other test data: look in past tests, the codebase and read-only data sources first. If something is still missing, or a call would create/change/delete data, ask once with the `ask_human` tool of the `orchestrator` MCP server (one self-contained question, then end your turn).',
    local
      ? 'Everything you create (scripts, result files, logs) goes in the current working directory. You may build and run the feature checkout below (build output is fine) but never commit, push or change work items or wiki pages: a local test writes no wiki page. Follow "Local test procedure" below instead of the wiki, hosted logs and deployed-version steps of the agent instructions.'
      : 'Everything you create locally (scripts, result files) goes in the current working directory. Local checkouts of the repos are available read-only (see below). Do not modify source code, push, or change work items, except linking the test page on the test task, as described in the agent instructions.',
    'Keep the human informed: call `report_progress` of the `orchestrator` MCP server at the start of each phase and every few test cases, and print one `API <METHOD> <url> -> <status> <ms>ms` line per HTTP request.',
    LIVE_CONSOLE,
    ...(local ? [] : [LOGS_LINKS_RULE]),
    local
      ? 'When finished, call `report_status` of the `orchestrator` MCP server exactly once: a short summary (counts, failures, not-covered, the branch and commit tested) and `outcome` (passed, failed, partial or blocked). Leave `pageUrl` empty.'
      : 'When finished, call `report_status` of the `orchestrator` MCP server exactly once: a short summary (counts, failures, not-covered), the test page URL as `pageUrl`, and `outcome` (passed, failed, partial or blocked).',
    'In `report_status`, list every failed case in `findings` (case id, title, severity blocker/major/minor, expected, actual, evidence link). The human decides per finding whether it is fixed in code or accepted, so make each one self-contained.',
    ...(test.retest ? retestLines(test.retest) : []),
    ...(resume ? ['The session was restarted: check the test pages and any local result files first and continue; never create duplicate pages.'] : []),
    '',
    `Environment: ${env.label}`,
    ...env.lines.map((l) => `- ${l}`),
    `Work tracker: ${ctx.trackerContext}.`,
    '',
    'Task the user selected:',
    describe(ctx.workItem),
    '',
    'Parent work item (story, bug or spike):',
    test.story ? describe(test.story) : '(none: the selected task has no parent)',
    '',
    'Other tasks under the parent:',
    ...(test.siblings.length ? test.siblings.map((s) => `- ${describeTestItem(s)}`) : ['- none']),
    '',
    'Artifact links (pull requests and commits) found on these work items:',
    ...links,
    '',
    'Local checkouts (read-only):',
    ...repos,
    ...(test.portals?.length ? portalSection(test.portals) : []),
    ...(local
      ? [
          '',
          `Repository under test: ${local.repo} (clone at ${local.repoDir}, fetched just now).`,
          local.checkoutDir
            ? `Feature checkout: ${local.checkoutDir}, detached at the latest origin/${local.branch} (${local.commit}).`
            : `No feature branch was found on origin (looked for: ${local.searched.join(', ')}). Find it from the pull request links above (or \`gh pr list --search "<work item reference>"\`), then create your own checkout: \`git -C ${local.repoDir} worktree add --detach <dir in your working directory> origin/<branch>\`. If there is no branch at all, report outcome blocked.`,
          '',
          ...LOCAL_PROCEDURE,
        ]
      : []),
  ].join('\n');
}
