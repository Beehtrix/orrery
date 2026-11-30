# Orrery

Orrery is a self-hosted orchestrator for AI coding agents. It runs in one Docker container on your machine, signs in to your tools once, and lets agents investigate, implement, review, test and ship the work items of your sprint, with every MCP call going through a gateway that enforces read-only rules and keeps an audit trail.

The name comes from the clockwork model of the solar system: many independent parts (agents, trackers, clouds, models) moving in sync around your work.

## What it does

| Area                              | What you get                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Chat**                          | Investigate issues across dev, staging and production with any engine and the MCP servers you pick (databases, logs, wikis, clouds, source control, work items). Tabular answers download as CSV, diagrams render as Mermaid. Restore or fork a chat from any message, change its model, reasoning effort and servers mid-conversation, and let it drive the app itself (start a flow, run an E2E test...) with your approval for every change. |
| **E2E tests**                     | End-to-end tests designed on a canvas or recorded in a live browser: HTTP calls, browser steps with sign-in, messages, database checks and commands, run per environment and exported as evidence (HTML, Markdown, JUnit, zip). Stories, bugs and dev tasks design them; technical and FA test tasks replay the story's tests.                                                                    |
| **Work items**                    | Your sprint and backlog from Azure DevOps, Jira, GitHub Issues, GitLab Issues or Linear as a tree. Per task: **Implement** (agent codes in a git worktree, reviews itself, fixes, opens the pull request), **Test** (local, dev or staging technical test with evidence), **Subtask** and **Estimate sprint**. States follow the pull request: in review when it opens, closed when it merges. |
| **Compare models**                | Give one task (a work item, a question or a prompt) to several engines and models, in parallel or one after another within what your machine can take, and compare cost, tokens, time, code quality and accuracy side by side to pick the model that suits you. |
| **Flows**                         | A story's pipeline as steps: implement, review, merge, wait for the dev deploy, test, release. Runs unattended and stops for a human when needed.                                                                                                                                                                                                                                              |
| **Monitoring**                    | A daily report of errors per service from Datadog, security findings from Dependabot and Snyk, and a suggested fix per finding that an agent can implement.                                                                                                                                                                                                                                    |
| **Deployments**                   | Optional GitOps releases through Azure Pipelines with Argo CD or Datadog rollout checks (configure your repository and pipelines in Settings). Start one from a task or story (its deploy task is created when missing), or watch a release someone else started from its pipeline run or pull request link; production releases tag the board's sign-off people.                              |
| **Automations**                   | Cron-scheduled agent prompts with a write policy (deny, ask, allow) whose results go to your team chat channels.                                                                                                                                                                                                                                                                                                   |
| **Dependabot, reviews, RabbitMQ** | Link each Dependabot pull request to a sprint task, follow your team's pull requests (approvals, Copilot review, checks), and inspect RabbitMQ queues.                                                                                                                                                                                                                                          |
| **MCP gateway**                   | Catalog of MCP servers, import from VS Code or Copilot CLI configs, OAuth sign-in for remote servers, per-server read-only policy and environment tags, audit of every tool call.                                                                                                                                                                                                              |
| **Agents and skills**             | Markdown agent and skill files (implementer, reviewer, fixer, tester, tasker...) you can edit, export and import from the UI.                                                                                                                                                                                                                                                                  |

## Engines

Coding runs need an agent with a shell and files; chat and automations can also use plain chat completion APIs.

| Engine                                                                        | Kind                          | Sign-in                                                                              |
| ----------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| GitHub Copilot CLI                                                            | ACP agent                     | GitHub sign-in or a fine-grained PAT with _Copilot Requests_                         |
| Claude Code (`@agentclientprotocol/claude-agent-acp`)                         | ACP agent                     | `ANTHROPIC_API_KEY` in Settings, or `claude` login                                   |
| OpenAI Codex (`@agentclientprotocol/codex-acp`)                               | ACP agent                     | `OPENAI_API_KEY` in Settings, or `codex` login                                       |
| Gemini CLI (`gemini --experimental-acp`)                                      | ACP agent                     | `GEMINI_API_KEY` in Settings, or `gemini` login                                      |
| Custom ACP agent                                                              | ACP agent                     | Any command that speaks the [Agent Client Protocol](https://agentclientprotocol.com) |
| Azure AI Foundry / Azure OpenAI, OpenAI, Anthropic, GitHub Models, OpenRouter | OpenAI-compatible API         | API key per connection                                                               |
| Ollama, LM Studio                                                             | OpenAI-compatible API (local) | None (pick a model that supports tool calls)                                         |

An engine is switched on in Settings > Engines only after its connection test passes (signed in, or the API key accepted), and its models are listed from that test. The **default engine** is the engine of every AI feature (chats, investigations, automations, monitoring, implement, review, test and tasking runs) and its models are the ones offered everywhere. Coding runs need a shell, so when the default is an API connection they use the **coding agent** chosen there instead. ACP agents see MCP servers only through the app gateway; API engines call MCP tools in-process, so the same policy and audit apply.

## Work trackers

| Tracker                  | Board fields                           | Sprint                                   | Token                                          |
| ------------------------ | -------------------------------------- | ---------------------------------------- | ---------------------------------------------- |
| Azure DevOps             | organization, project, team, area path | team iteration (with burndown)           | Azure sign-in or PAT                           |
| Jira Cloud / Data Center | site URL, project key, board id        | active sprint of the board               | email + API token (Cloud) or PAT (Data Center) |
| GitHub Issues            | owner, repository                      | open milestone with the nearest due date | GitHub sign-in or token                        |
| GitLab Issues            | GitLab URL, project path               | active milestone                         | personal access token (`api`)                  |
| Linear                   | team key                               | active cycle                             | personal API key                               |
| Trello                   | board short link or id                 | none (backlog only)                      | API key of a Power-Up + token                  |
| ClickUp                  | List id                                | none (backlog only)                      | personal API token (`pk_...`)                  |
| Asana                    | project gid                            | none (backlog only)                      | personal access token                          |
| monday.com               | board id, Status column id (optional)  | none (backlog only)                      | API token                                      |

Agents reach the tracker through its MCP server (Azure DevOps, Atlassian, GitHub, GitLab or Linear from the catalog), always exposed to them as `tracker`. Commits, branches and pull requests use the tracker's reference: `AB#123`, `PROJ-123`, `#123` (branch `issue-123`) or `ENG-123`.

The four newer trackers follow their documented APIs only: Trello REST, ClickUp API v2, Asana API 1.0 and the monday.com GraphQL API (version `2026-10`). None of them documents a sprint API, so their boards show the backlog. Where the API has no field for something, the app says so instead of guessing:

- **Trello**: the board's open lists are the states (lists named Done or Closed count as finished). Trello has no cards under cards, so each card is a task of its own. A member's email is readable only for the token's own user, so people are addressed by their Trello username.
- **ClickUp**: the List's statuses are the states and subtasks the child tasks; estimates are the time estimate in hours. ClickUp v2 attaches files only, so pull request links are posted as comments. People are those with explicit access to the List.
- **Asana**: the project's sections are the states, plus Completed; subtasks are Open or Completed. Asana has no estimate field. Links are external attachments.
- **monday.com**: the labels of the Status column are the states (done labels are finished), the first People column is the assignee and the first Long text column the description. Subitems are the child tasks; links are posted as updates.

Their string ids get a stable local number the first time they are seen; the work item keeps its own link.

## Compare models

**Compare models** runs one task with several engines and models and shows the results next to each other, so you can choose a model by evidence instead of by reputation. Start it from the page, or from the compare icon on any work item (the text of the work item becomes the task).

| Task      | What each candidate does                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Implement | Codes the task in its own git checkout and branch of your repository. Nothing is pushed and no pull request is opened.        |
| Investigate | Answers a question with read-only MCP servers (and your repository, if you pick one). API connections can take part.         |
| Custom    | Gets any prompt in its own checkout.                                                                                          |

Every candidate gets exactly the same text and works in a private clone, at the same commit, without a remote. A setup command (`npm ci`...) prepares the clone before its time starts. Agents that approve their own actions are switched to asking the app, which denies pushes and destructive commands. One that ends its turn before it reports to be finished is reminded; if that does not help it is **incomplete** and not ranked.

**With and without a framework.** Each candidate can work with [Spec Kit](https://github.com/github/spec-kit), [OpenSpec](https://github.com/Fission-AI/OpenSpec) (both at a pinned version) or a framework of your own: a setup command, the steps to send, and its files. Add the same model with and without it, and the framework is the only difference. Its documents are left out of the diff and hidden from the judge; time, tokens and cost are recorded for each step.

**What decides**, from the most to the least reliable:

1. **Facts.** Checks run by the app on a clean copy of what was committed: your check command (also on the unchanged code, so failures that were there before show), a hidden acceptance test the candidates never see, whether a candidate's own tests fail on the original code, and integrity notes (edited tests, changed configuration, skipped checks).
2. **The judge.** Three independent passes, each with new letters in a new order; the median counts. The judge reports findings and the app computes the scores from them (10, minus 6 for a blocker, 3 for a major and 1 for a minor finding per criterion). A finding needs a literal quote: one that does not exist in the result, or that is outside the task, is thrown out. Facts limit the scores: correctness is at most 3 when the check fails. The overall score is the weakest criterion, not the average, and nothing that fails its checks can win.
3. **Confidence.** High, medium or low, with every reason: nothing executed, unfinished candidates, a small judge or one that is also a candidate, passes that disagree, fewer than three runs of each, or a difference too small to tell apart. Use **Runs of each** to see how much a model varies.

**What is recorded for each candidate**, as it happens, in the database and in `compare/<comparison>/<candidate>/events.jsonl` of the data volume: tokens (with cache) and cost as the engine reports them, checked against Claude Code's own session log where there is one; the exact model behind an alias; the time of the model apart from the tools it waited for; tool calls, denied permissions, files, lines and a complexity heuristic of the code that ships. An engine that reports no cost shows none, or an estimate from a price you enter (an upper bound: cached input is priced in full).

The scoreboard combines these with weights you set (presets: balanced, quality first, lowest cost, fastest). Cost, speed and simplicity are in proportion: twice the cost scores half. Results within 5 points are called a tie. A candidate that cannot be scored on something (no cost reported, no tests) is judged on the rest, not on zero. The report exports as Markdown.

**Your machine is protected.** Agents compile and run tests, so too many at once can freeze a PC or get the container killed. Before anything starts the app reads the machine (cores and memory, the limits of the container, CPU load, GPU) and tells you whether the candidates fit:

- **ok**: they fit with room to spare. **warn**: they fit in memory but would slow the machine; you must confirm. **block**: memory would run out; the app refuses and suggests running them one after another or a few at a time.
- You choose how to run them: automatically (as many as fit), all in parallel, one after another, or a number at the same time. Candidates on the same local model server (Ollama, LM Studio) always run one at a time.
- A candidate only starts when the memory it needs is really free, counting what the ones that just started have not used yet; with the CPU saturated, the next one waits for the one before it. This holds even when you confirmed a strained run.
- **Machine limits** sets your own cap on agents at once and how much memory and CPU stay free for everything else.

Check, setup and framework commands run with the permissions of the app, so only use commands you would run yourself. Candidates share one machine and one user account: they are kept apart by private clones, not by a sandbox.

The memory and CPU a candidate needs are estimates for a typical coding agent (about 1.4 GB and one core to implement, 0.8 GB to investigate). Run Docker with enough memory (see Requirements), as the container's own limits are what the planner sees.

## Team chat

**Settings > Team chat** posts the app's notifications (agent needs you, pull request ready, deployments, flows, automations...) to Slack, Microsoft Teams, Discord or any service with a webhook. Messages are only sent, so nothing has to reach the app from the outside. Webhook URLs are stored in the vault.

| App             | Webhook                                                                                      | Message                                         |
| --------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Slack           | an app with Incoming Webhooks                                                                | Block Kit with a text fallback                  |
| Microsoft Teams | a Workflows "When a Teams webhook request is received" trigger (connectors retired May 2026) | Adaptive Card with an Open in Orrery button     |
| Discord         | a channel webhook                                                                            | an embed, with mentions turned off              |
| Other webhook   | any URL that takes a JSON POST (Mattermost, Rocket.Chat, Google Chat, n8n, Zapier...)        | `{ text, title, body, url, event, source, timestamp }` |

Automations have no webhook of their own: a finished automation is an `automation` notification, so every channel that picked it posts the result. (A webhook URL saved on an automation by an earlier version becomes a channel on the first start.) A release announcement (Deployments: the message of a release PR, which you can edit for 10 seconds before it goes out) is posted to the channels that picked **Release announcements**; Teams tags the people it names. A Teams webhook saved in Settings > Deployments by an earlier version becomes a channel on the first start. Each channel picks its notifications and has a **Send a test** button. Posts to a channel are spaced as the service allows (Slack about one a second, Teams four a second), and a 429 is retried once after the wait it asks for. Set `PUBLIC_URL` so the links in the messages open for your team.

## Clouds

- **Azure**: device-code sign-in (`az login`), used by the Azure and Azure DevOps MCP servers, PostgreSQL with Entra ID, Azure Artifacts NuGet feeds and git for Azure Repos.
- **AWS**: access keys or IAM Identity Center (SSO) with a device code. The app writes a dedicated `orrery` profile in its data volume, so the AWS CLI, the agents and the awslabs MCP servers (AWS API, CloudWatch, documentation) all use it.

## Demo mode

To show the app without accounts, VPN or real data, turn on **Settings > Advanced > Demo mode**. Every page is then served by a simulator in the browser (`web/src/demo`) with a fictitious team (Contoso, Northwind, the Payments Squad): agents stream their tool calls, monitoring reports run, flows advance, deployments get approved and RabbitMQ taps receive messages. Nothing is sent to the server, so no MCP server, Azure DevOps, GitHub or database is called and your data is left untouched.

- A banner marks the demo and has a **Tour** menu that walks through the features; **Exit demo** (or the same switch) turns it off at any time.
- The setting is stored in this browser only; reloading starts the simulation again from its initial state.

When you add an endpoint the UI calls, add its simulated counterpart in `web/src/demo/fixtures` (`test/demo-router.test.ts` checks that each endpoint is simulated once).

## Requirements

- Docker Desktop or Docker Engine (Linux containers), about 4 GB of RAM for the container.
- At least one engine: a GitHub Copilot subscription, an Anthropic, OpenAI or Gemini key, an Azure AI Foundry deployment, or a local Ollama.

## Install and start

```bash
cp .env.example .env        # set HOST_WORKSPACE_PATH to your clones folder
docker compose up -d --build
```

Open http://localhost:8090 and follow the setup wizard: passphrase, sign-ins, MCP servers, work tracking and repositories, then a test chat.

- The port is bound to `127.0.0.1` only: the app holds your sign-ins, do not expose it on a network.
- All state (database, encrypted secrets, clones, worktrees, agent files) lives in the `orrery-data` volume.
- Optional mounts: `/import` (MCP configs imported on first start), `/host` (your clones, for the local and VS Code implement modes), the Docker socket (for MCP servers started with `docker run`). Remove the socket mount and `group_add` if you do not need them.
- **Updates:** when the clone you started from is behind `main` on GitHub, a banner offers **Update & rebuild**: it pulls and runs `docker compose up -d --build` from a short-lived helper container (needs the Docker socket and your clone under `HOST_WORKSPACE_PATH`). Set `ORRERY_UPDATE_REPO=owner/repo` when the clone has no GitHub origin.
- **Share your setup:** Settings > Export & import writes engines, boards, repositories, MCP servers, agents and skills, monitoring, deployments and automations to a file, secrets sealed with a password; Import checks every item against your sign-ins before saving it. Your own sign-ins and tokens are never exported.

## Configuration

| Environment variable  | Default                 | Purpose                                                                            |
| --------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `PORT`                | `8080`                  | HTTP port inside the container.                                                    |
| `PUBLIC_URL`          | `http://localhost:8080` | URL your browser uses; OAuth redirects come back to `<PUBLIC_URL>/oauth/callback`. |
| `ORRERY_MASTER_KEY`   | generated               | Key of the encrypted secrets; by default a random key in `/data/master.key`.       |
| `ORRERY_AUTH`         |                         | `none` skips the passphrase, which is otherwise required (trusted single-user machine only). |
| `ORRERY_ALLOWED_HOSTS` |                       | Comma separated host names besides `localhost` and the one of `PUBLIC_URL` the app answers to (a guard against DNS rebinding). |
| `HOST_WORKSPACE_PATH` | `~/src`                 | Host folder mounted at `/host`.                                                    |
| `COPILOT_PATH`        | `copilot`               | Copilot CLI command.                                                               |
| `TZ`                  | `UTC`                   | Fallback time zone of schedules.                                                   |

## Architecture

```mermaid
flowchart LR
  UI[React UI] --> API[Fastify server]
  API --> DB[(SQLite + encrypted secrets)]
  API --> RUNS[Run manager]
  RUNS -->|ACP over stdio| AGENTS[Copilot / Claude Code / Codex / Gemini]
  RUNS -->|chat completions| LLM[Foundry / OpenAI / Anthropic / Ollama]
  AGENTS -->|HTTP + run token| GW[MCP gateway]
  LLM --> GW
  GW --> MCP[MCP servers: tracker, GitHub, Datadog, Azure, AWS, databases, Playwright]
  RUNS --> TRK[Tracker adapters: Azure DevOps, Jira, GitHub, GitLab, Linear]
```

- `server/engine`: ACP agents (`agents.ts`), OpenAI-compatible engine (`openai.ts`), registry and model discovery.
- `server/trackers`: the `Tracker` interface and one adapter per provider; add a provider by implementing it and registering it in `trackers/index.ts`.
- `server/mcp`: catalog, gateway, read-only policy, OAuth, upstream connections.
- `server/runs`, `server/flows`, `server/monitoring`, `server/deploy`: the features above.
- `server/compare`: model comparison: capacity planner (`capacity.ts`), scheduler and judge (`service.ts`), per-candidate recorder and event log, diff and complexity analysis.
- `assets/agents`, `assets/skills`: bundled agent and skill files, seeded into the agents' home on first start.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build      # server (tsc) + web (vite) into dist/
npm start          # http://localhost:8080 with data in ./.data
npm run dev        # server with reload + UI with hot reload on :5173
```

Outside Docker the app uses the tools of your machine (`copilot`, `npx`, `az`, `aws`, `gh`). The dev container (`.devcontainer`) runs the same image with the sources mounted.

## Security

- Secrets are encrypted with AES-256-GCM; the UI never receives them back.
- Every agent run gets its own short-lived gateway token, limited to the MCP servers of the run.
- Database servers are read-only; MCP writes on servers tagged `stg` or `prd` need your approval unless the permission level says otherwise.
- Agents work in their own git worktrees and cannot push to branches other than their own.

## Contributing and license

Pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

Released under the [MIT License](LICENSE).
