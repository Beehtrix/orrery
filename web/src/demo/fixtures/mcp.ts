/**
 * MCP servers of the demo: three PostgreSQL environments, a legacy SQL Server, Azure DevOps, GitHub, Datadog, Atlassian
 * and friends, with connect/reconnect/OAuth transitions, a tool tester and the gateway audit log.
 */
import type { CatalogEntry, EnvTag, McpServerConfig, McpState, McpStatus, McpTool } from '../../types';
import type { AuditRow } from '../../pages/Settings';
import { DemoHttpError, route } from '../router';
import { ago, clone, DAY, emit, HOUR, MINUTE, sleep } from '../util';
import { GITHUB_ORG, ME, ORG, PEOPLE, PROJECT, REPOS, STORIES, TASKS, TEAM } from '../world';

interface ToolDef {
  name: string;
  description: string;
  props?: Record<string, string>;
  required?: string[];
  write?: boolean;
}

interface DemoServer {
  config: McpServerConfig;
  state: McpState;
  error?: string;
  connectedAt?: number;
  oauthSignedIn?: boolean;
  tools: ToolDef[];
  logs: string[];
}

const MASK = '********';
const SECRET_KEY = /token|secret|password|passwd|key|authorization|cookie/i;
const WRITE_VERBS =
  /(^|[_\-.])(create|update|delete|drop|insert|write|remove|set|add|upsert|patch|put|post|edit|merge|push|transition|move|rename|execute_sql|run_command|apply|cancel|close|link|unlink|comment|upload|assign|archive|restore|grant|revoke|truncate|alter|commit|fork|publish|send|reply|approve|reject|resolve|trigger|start|stop|restart|deploy|scale|purge)([_\-.]|$)/i;
const READ_ONLY_ERROR = 'Only SELECT/WITH/SHOW/EXPLAIN queries are allowed on a read-only server.';

const tool = (name: string, description: string, props?: Record<string, string>, required?: string[], write?: boolean): ToolDef => ({ name, description, props, required, write });

const isWrite = (t: ToolDef): boolean => t.write ?? WRITE_VERBS.test(t.name);

function visible(cfg: McpServerConfig, t: ToolDef): boolean {
  if (cfg.toolDeny.includes(t.name)) {
    return false;
  }
  return !cfg.readOnly || cfg.toolAllow.includes(t.name) || !isWrite(t);
}

function readOnlySqlProblem(sql: string): string | undefined {
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .trim()
    .replace(/;\s*$/, '');
  if (!stripped) {
    return 'Empty query.';
  }
  if (stripped.includes(';')) {
    return 'Only a single statement is allowed.';
  }
  if (!/^(select|with|show|explain|values|table)\b/i.test(stripped)) {
    return READ_ONLY_ERROR;
  }
  const bad = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|exec|execute|into)\b/i.exec(stripped);
  return bad ? `Keyword "${bad[1]}" is not allowed on a read-only server.` : undefined;
}

// ---------- tool sets ----------

const sqlTools = (readOnly: boolean, dialect: 'PostgreSQL' | 'SQL Server'): ToolDef[] => [
  tool('list_databases', `List the databases on the ${dialect} server.`, {}, [], false),
  tool('list_tables', 'List tables and views, optionally filtered by schema.', { schema: 'string', database: 'string' }, [], false),
  tool('describe_table', 'Columns, types and nullability of a table.', { schema: 'string', table: 'string', database: 'string' }, ['table'], false),
  tool(
    'query',
    `Run a SQL query and return columns and rows as JSON (at most 500 rows).${readOnly ? ' Read-only: only a single SELECT/WITH statement is allowed.' : ''}`,
    { sql: 'string', database: 'string' },
    ['sql'],
    !readOnly,
  ),
];

const ADO_TOOLS: ToolDef[] = [
  tool('core_list_projects', 'Retrieve the projects of the Azure DevOps organization.', { top: 'number' }),
  tool('core_list_project_teams', 'Retrieve the teams of a project.', { project: 'string' }, ['project']),
  tool('wit_get_work_item', 'Get a work item by id, with its fields and relations.', { id: 'number', project: 'string', expand: 'string' }, ['id']),
  tool('wit_my_work_items', 'Work items assigned to or recently touched by the signed-in user.', { project: 'string', type: 'string' }, ['project']),
  tool('wit_get_work_items_for_iteration', 'Work items of an iteration of a team.', { project: 'string', team: 'string', iterationId: 'string' }, ['project', 'iterationId']),
  tool('wit_list_work_item_comments', 'Comments of a work item.', { project: 'string', workItemId: 'number' }, ['workItemId']),
  tool('wit_add_work_item_comment', 'Add a comment to a work item (markdown or HTML).', { project: 'string', workItemId: 'number', comment: 'string' }, ['workItemId', 'comment']),
  tool('wit_create_work_item', 'Create a work item (Task, Bug, User Story...).', { project: 'string', workItemType: 'string', fields: 'array' }, ['project', 'workItemType', 'fields']),
  tool('wit_update_work_item', 'Update fields of a work item (state, remaining work, assigned to...).', { id: 'number', updates: 'array' }, ['id', 'updates']),
  tool('wit_add_child_work_items', 'Create child work items under a parent.', { parentId: 'number', project: 'string', workItemType: 'string', items: 'array' }, ['parentId', 'items']),
  tool('work_list_team_iterations', 'Iterations of a team, with the current one flagged.', { project: 'string', team: 'string', timeframe: 'string' }, ['project', 'team']),
  tool('repo_list_pull_requests_by_repo', 'Pull requests of an Azure Repos repository.', { repositoryId: 'string', status: 'string' }, ['repositoryId']),
  tool('pipelines_get_builds', 'Builds of a pipeline definition, newest first.', { project: 'string', definitions: 'array', top: 'number' }, ['project']),
  tool('pipelines_run_pipeline', 'Queue a pipeline run.', { project: 'string', pipelineId: 'number', branch: 'string' }, ['project', 'pipelineId']),
  tool('search_workitem', 'Full text search over work items.', { searchText: 'string', project: 'array', top: 'number' }, ['searchText']),
];

const GITHUB_TOOLS: ToolDef[] = [
  tool('get_me', 'Details of the authenticated GitHub user.', {}, [], false),
  tool('search_pull_requests', 'Search pull requests with GitHub search syntax.', { query: 'string', perPage: 'number' }, ['query']),
  tool('list_pull_requests', 'List pull requests of a repository.', { owner: 'string', repo: 'string', state: 'string' }, ['owner', 'repo']),
  tool('pull_request_read', 'Read a pull request: details, diff, files, reviews, comments or status checks.', { method: 'string', owner: 'string', repo: 'string', pullNumber: 'number' }, ['method', 'owner', 'repo', 'pullNumber']),
  tool('create_pull_request', 'Open a pull request.', { owner: 'string', repo: 'string', title: 'string', head: 'string', base: 'string', body: 'string', draft: 'boolean' }, ['owner', 'repo', 'title', 'head', 'base']),
  tool('pull_request_review_write', 'Create, submit or delete a pull request review.', { method: 'string', owner: 'string', repo: 'string', pullNumber: 'number', event: 'string', body: 'string' }, ['method', 'owner', 'repo', 'pullNumber']),
  tool('get_file_contents', 'Contents of a file or directory.', { owner: 'string', repo: 'string', path: 'string', ref: 'string' }, ['owner', 'repo']),
  tool('search_code', 'Search code across repositories.', { query: 'string', perPage: 'number' }, ['query']),
  tool('list_commits', 'Commits of a branch.', { owner: 'string', repo: 'string', sha: 'string', perPage: 'number' }, ['owner', 'repo']),
  tool('create_branch', 'Create a branch from another branch.', { owner: 'string', repo: 'string', branch: 'string', from_branch: 'string' }, ['owner', 'repo', 'branch']),
  tool('issue_read', 'Read an issue, its comments, labels or sub-issues.', { method: 'string', owner: 'string', repo: 'string', issue_number: 'number' }, ['method', 'owner', 'repo', 'issue_number']),
  tool('actions_list', 'List workflows, workflow runs, jobs or artifacts.', { method: 'string', owner: 'string', repo: 'string' }, ['method', 'owner', 'repo']),
  tool('get_job_logs', 'Logs of a workflow job, or of every failed job of a run.', { owner: 'string', repo: 'string', run_id: 'number', failed_only: 'boolean' }, ['owner', 'repo'], false),
  tool('list_dependabot_alerts', 'Open Dependabot alerts of a repository.', { owner: 'string', repo: 'string', severity: 'string' }, ['owner', 'repo']),
];

const DATADOG_TOOLS: ToolDef[] = [
  tool('search_datadog_logs', 'Search logs with the Datadog query syntax over a time range.', { query: 'string', from: 'string', to: 'string', limit: 'number' }, ['query']),
  tool('analyze_datadog_logs', 'Group and count logs (facets, top values, timeseries).', { query: 'string', groupBy: 'array', from: 'string' }, ['query']),
  tool('search_datadog_spans', 'Search APM spans.', { query: 'string', from: 'string', limit: 'number' }, ['query']),
  tool('get_datadog_trace', 'A full trace by id, with every span.', { traceId: 'string' }, ['traceId']),
  tool('search_datadog_monitors', 'Monitors and their current status.', { query: 'string' }),
  tool('get_datadog_metric', 'Timeseries of a metric query.', { query: 'string', from: 'string', to: 'string' }, ['query']),
  tool('search_datadog_incidents', 'Incidents, newest first.', { query: 'string' }),
  tool('search_datadog_dashboards', 'Find dashboards by title.', { query: 'string' }),
  tool('search_datadog_services', 'Services of the APM catalog with owners and links.', { query: 'string' }),
  tool('create_datadog_notebook', 'Create a notebook with cells.', { name: 'string', cells: 'array' }, ['name']),
];

const ATLASSIAN_TOOLS: ToolDef[] = [
  tool('getAccessibleAtlassianResources', 'Cloud sites the signed-in user can access.', {}, [], false),
  tool('searchConfluenceUsingCql', 'Search Confluence content with CQL.', { cloudId: 'string', cql: 'string', limit: 'number' }, ['cloudId', 'cql']),
  tool('getConfluencePage', 'A Confluence page with its body.', { cloudId: 'string', pageId: 'string' }, ['cloudId', 'pageId']),
  tool('getConfluencePageDescendants', 'Child pages of a page.', { cloudId: 'string', pageId: 'string' }, ['cloudId', 'pageId']),
  tool('getConfluenceSpaces', 'Confluence spaces.', { cloudId: 'string' }, ['cloudId']),
  tool('createConfluencePage', 'Create a Confluence page under a parent.', { cloudId: 'string', spaceId: 'string', parentId: 'string', title: 'string', body: 'string' }, ['cloudId', 'spaceId', 'title', 'body']),
  tool('updateConfluencePage', 'Replace the body of a Confluence page.', { cloudId: 'string', pageId: 'string', title: 'string', body: 'string' }, ['cloudId', 'pageId', 'body']),
  tool('createConfluenceFooterComment', 'Comment on a Confluence page.', { cloudId: 'string', pageId: 'string', body: 'string' }, ['cloudId', 'pageId', 'body']),
  tool('searchJiraIssuesUsingJql', 'Search Jira issues with JQL.', { cloudId: 'string', jql: 'string' }, ['cloudId', 'jql']),
  tool('getJiraIssue', 'A Jira issue with its fields.', { cloudId: 'string', issueIdOrKey: 'string' }, ['cloudId', 'issueIdOrKey']),
];

const LEARN_TOOLS: ToolDef[] = [
  tool('microsoft_docs_search', 'Search official Microsoft documentation and return the most relevant chunks.', { query: 'string' }, ['query']),
  tool('microsoft_docs_fetch', 'Fetch a Microsoft Learn page as markdown.', { url: 'string' }, ['url']),
  tool('microsoft_code_sample_search', 'Search official code samples.', { query: 'string', language: 'string' }, ['query']),
];

const PLAYWRIGHT_TOOLS: ToolDef[] = [
  tool('browser_navigate', 'Navigate to a URL.', { url: 'string' }, ['url'], false),
  tool('browser_snapshot', 'Accessibility snapshot of the current page, better than a screenshot for acting.', {}, [], false),
  tool('browser_click', 'Click an element of the page.', { element: 'string', ref: 'string' }, ['element', 'ref'], false),
  tool('browser_type', 'Type text into an editable element.', { element: 'string', ref: 'string', text: 'string', submit: 'boolean' }, ['element', 'ref', 'text'], false),
  tool('browser_fill_form', 'Fill several form fields at once.', { fields: 'array' }, ['fields'], false),
  tool('browser_select_option', 'Select an option in a dropdown.', { element: 'string', ref: 'string', values: 'array' }, ['element', 'ref', 'values'], false),
  tool('browser_wait_for', 'Wait for text to appear or disappear, or for a time.', { text: 'string', textGone: 'string', time: 'number' }, [], false),
  tool('browser_take_screenshot', 'Screenshot of the page or an element.', { type: 'string', fullPage: 'boolean' }, [], false),
  tool('browser_console_messages', 'Console messages of the page.', {}, [], false),
  tool('browser_network_requests', 'Network requests since the page loaded.', {}, [], false),
  tool('browser_tabs', 'List, create, close or select a tab.', { action: 'string', index: 'number' }, ['action'], false),
  tool('browser_close', 'Close the page.', {}, [], false),
];

const AZURE_TOOLS: ToolDef[] = [
  tool('subscription_list', 'Azure subscriptions of the signed-in account.', {}, [], false),
  tool('group_list', 'Resource groups of a subscription.', { subscription: 'string' }, ['subscription'], false),
  tool('keyvault', 'Key Vault secrets, keys and certificates (names and metadata; values only when asked).', { command: 'string', vault: 'string' }, ['command']),
  tool('storage', 'Storage accounts, containers, blobs and tables.', { command: 'string', account: 'string' }, ['command']),
  tool('monitor', 'Log Analytics queries and metrics.', { command: 'string', workspace: 'string', query: 'string' }, ['command']),
  tool('appconfig', 'App Configuration key-values and feature flags.', { command: 'string', account: 'string' }, ['command']),
  tool('aks', 'AKS clusters and node pools.', { command: 'string', subscription: 'string' }, ['command']),
  tool('servicebus', 'Service Bus queues, topics and peeked messages.', { command: 'string', namespace: 'string' }, ['command']),
  tool('postgres', 'Azure Database for PostgreSQL servers and parameters.', { command: 'string', server: 'string' }, ['command']),
  tool('redis', 'Azure Cache for Redis instances.', { command: 'string' }, ['command']),
  tool('resourcehealth', 'Availability status of resources.', { command: 'string', resourceId: 'string' }, ['command']),
  tool('role', 'Role assignments.', { command: 'string', scope: 'string' }, ['command']),
];

const MEMORY_TOOLS: ToolDef[] = [
  tool('create_entities', 'Create entities in the knowledge graph.', { entities: 'array' }, ['entities']),
  tool('create_relations', 'Create relations between entities.', { relations: 'array' }, ['relations']),
  tool('add_observations', 'Add observations to entities.', { observations: 'array' }, ['observations']),
  tool('read_graph', 'Read the whole knowledge graph.', {}, [], false),
  tool('search_nodes', 'Search entities by name, type or observation.', { query: 'string' }, ['query'], false),
  tool('open_nodes', 'Open entities by name.', { names: 'array' }, ['names'], false),
  tool('delete_entities', 'Delete entities and their relations.', { entityNames: 'array' }, ['entityNames']),
];

const SNYK_TOOLS: ToolDef[] = [
  tool('list_orgs', 'List the Snyk organizations the token can read.', {}, [], false),
  tool('list_projects', 'Snyk projects (targets) of a repository.', { repository: 'string' }, ['repository'], false),
  tool('list_issues', 'Open vulnerabilities of a repository by severity.', { repository: 'string', severity: 'string' }, ['repository'], false),
];

const SNYK_SCAN_TOOLS: ToolDef[] = [
  tool('snyk_sca_scan', 'Scan the open source dependencies of a folder.', { path: 'string' }, ['path'], false),
  tool('snyk_code_scan', 'Static analysis of the source code of a folder.', { path: 'string' }, ['path'], false),
  tool('snyk_iac_scan', 'Scan infrastructure as code (Terraform, Kubernetes, Helm).', { path: 'string' }, ['path'], false),
  tool('snyk_container_scan', 'Scan a container image.', { image: 'string' }, ['image'], false),
  tool('snyk_auth_status', 'Whether the CLI is authenticated.', {}, [], false),
];

const GENERIC_TOOLS: ToolDef[] = [tool('get_status', 'Health and version of the server.', {}, [], false), tool('search', 'Search the data the server exposes.', { query: 'string' }, ['query'], false)];

const TOOLS_BY_CATALOG: Record<string, ToolDef[]> = {
  'azure-devops': ADO_TOOLS,
  github: GITHUB_TOOLS,
  datadog: DATADOG_TOOLS,
  atlassian: ATLASSIAN_TOOLS,
  'microsoft-learn': LEARN_TOOLS,
  playwright: PLAYWRIGHT_TOOLS,
  azure: AZURE_TOOLS,
  memory: MEMORY_TOOLS,
  snyk: SNYK_TOOLS,
  'snyk-cli': SNYK_SCAN_TOOLS,
};

function sqlKind(cfg: McpServerConfig): 'postgres' | 'mssql' | undefined {
  if (cfg.catalogId === 'postgres' || cfg.args?.some((a) => a.includes('builtin:postgres'))) {
    return 'postgres';
  }
  return cfg.catalogId === 'mssql' || cfg.args?.some((a) => a.includes('builtin:mssql')) ? 'mssql' : undefined;
}

function toolsFor(cfg: McpServerConfig): ToolDef[] {
  const sql = sqlKind(cfg);
  if (sql) {
    return sqlTools(cfg.readOnly, sql === 'postgres' ? 'PostgreSQL' : 'SQL Server');
  }
  return TOOLS_BY_CATALOG[cfg.catalogId ?? ''] ?? TOOLS_BY_CATALOG[cfg.name] ?? GENERIC_TOOLS;
}

// ---------- catalog ----------

const envTagField = { key: 'envTag', label: 'Environment', default: 'none', options: ['none', 'local', 'dev', 'stg', 'prd'] };

interface CatalogTemplate extends CatalogEntry {
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  readOnly?: boolean;
  oauth?: boolean;
  useGithubAuth?: boolean;
}

const CATALOG: CatalogTemplate[] = [
  {
    id: 'postgres',
    title: 'PostgreSQL (built-in, read-only)',
    description: 'Query an (Azure) PostgreSQL database. Uses your Azure sign-in (Entra ID) or a password. Runs every query in a read-only transaction.',
    signIn: 'azure',
    transport: 'stdio',
    command: 'node',
    args: ['${builtin:postgres}'],
    env: { PGHOST: '{{host}}', PGPORT: '{{port}}', PGDATABASE: '{{database}}', PGUSER: '{{user}}', PGPASSWORD: '{{password}}', AZURE_USE_AAD: '{{aad}}', PG_READONLY: 'true' },
    fields: [
      { key: 'host', label: 'Host', required: true, help: 'e.g. myserver.postgres.contoso.example' },
      { key: 'port', label: 'Port', default: '5432' },
      { key: 'database', label: 'Database', required: true },
      { key: 'user', label: 'User', required: true, help: 'Your Entra user (name@company.com) or a database role' },
      { key: 'aad', label: 'Use Azure sign-in (Entra ID)', default: 'true', options: ['true', 'false'] },
      { key: 'password', label: 'Password (only without Entra ID)', secret: true },
      envTagField,
    ],
    readOnly: true,
    defaultName: 'postgres',
  },
  {
    id: 'mssql',
    title: 'SQL Server (built-in, read-only)',
    description: 'Query SQL Server with your Windows (domain) sign-in, a SQL login or Entra ID. Writes are always rolled back when read-only.',
    signIn: 'windows',
    transport: 'stdio',
    command: 'node',
    args: ['${builtin:mssql}'],
    env: { MSSQL_SERVER: '{{server}}', MSSQL_DATABASE: '{{database}}', MSSQL_AUTH: '{{auth}}', MSSQL_DOMAIN: '${signin:windows.domain}', MSSQL_USER: '{{user}}', MSSQL_PASSWORD: '{{password}}', MSSQL_READONLY: 'true' },
    fields: [
      { key: 'server', label: 'Server', required: true, help: 'host, host,port or host\\instance' },
      { key: 'database', label: 'Default database', default: 'master' },
      { key: 'auth', label: 'Authentication', default: 'windows', options: ['windows', 'kerberos', 'sql', 'aad'], help: 'windows = your Windows sign-in (like Trusted_Connection)' },
      { key: 'user', label: 'User (sql auth only)', default: '' },
      { key: 'password', label: 'Password (sql auth only)', secret: true },
      envTagField,
    ],
    readOnly: true,
    defaultName: 'mssql',
  },
  {
    id: 'azure-devops',
    title: 'Azure DevOps',
    description: 'Work items, repos, pull requests and pipelines. Uses your Azure sign-in.',
    signIn: 'azure',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@azure-devops/mcp', '{{organization}}', '--authentication', 'azcli'],
    fields: [{ key: 'organization', label: 'Organization', required: true, default: ORG }],
    defaultName: 'azure-devops',
  },
  {
    id: 'github',
    title: 'GitHub',
    description: 'GitHub remote MCP server. Uses your GitHub sign-in.',
    signIn: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    fields: [],
    useGithubAuth: true,
    defaultName: 'github',
  },
  {
    id: 'datadog',
    title: 'Datadog',
    description: 'Logs, traces, metrics and monitors. Needs an API key and an application key.',
    signIn: 'keys',
    transport: 'http',
    url: 'https://mcp.datadoghq.com/v1/mcp',
    headers: { DD_API_KEY: '{{apiKey}}', DD_APPLICATION_KEY: '{{appKey}}' },
    fields: [
      { key: 'apiKey', label: 'API key', secret: true, required: true },
      { key: 'appKey', label: 'Application key', secret: true, required: true },
    ],
    defaultName: 'datadog',
  },
  {
    id: 'atlassian',
    title: 'Atlassian (Confluence, Jira)',
    description: 'Atlassian remote MCP server. Sign in with your Atlassian account in the browser.',
    signIn: 'oauth',
    transport: 'http',
    url: 'https://mcp.atlassian.com/v1/mcp',
    fields: [],
    oauth: true,
    defaultName: 'atlassian',
  },
  {
    id: 'snyk',
    title: 'Snyk reports (built-in, read-only)',
    description:
      'Open vulnerabilities of your Snyk projects through the Snyk REST API (what the Snyk UI and Analytics show), per repository: finds the pipeline targets named after the repository. Needs a Snyk API token or a Snyk CLI OAuth token.',
    signIn: 'keys',
    transport: 'stdio',
    command: 'node',
    args: ['${builtin:snyk}'],
    env: { SNYK_TOKEN: '{{token}}', SNYK_ORG_IDS: '{{orgs}}', SNYK_API_URL: '{{apiUrl}}' },
    fields: [
      { key: 'token', label: 'Snyk API token', secret: true, required: true },
      { key: 'orgs', label: 'Organization ids or slugs (optional, comma-separated)', default: '', help: 'Empty = every organization the token can read' },
      { key: 'apiUrl', label: 'API URL', default: 'https://api.snyk.io', options: ['https://api.snyk.io', 'https://api.eu.snyk.io', 'https://api.au.snyk.io'] },
    ],
    readOnly: true,
    defaultName: 'snyk',
  },
  {
    id: 'snyk-cli',
    title: 'Snyk (official MCP, local scans)',
    description: "Snyk's own MCP server (`snyk mcp`): scans code checked out in the container (open source, code, IaC, containers). It cannot read existing Snyk reports; use \"Snyk reports\" for monitoring.",
    signIn: 'keys',
    transport: 'stdio',
    command: 'snyk',
    args: ['mcp', '-t', 'stdio'],
    env: { SNYK_TOKEN: '{{token}}' },
    fields: [{ key: 'token', label: 'Snyk API token', secret: true, required: true }],
    defaultName: 'snyk-scan',
  },
  {
    id: 'microsoft-learn',
    title: 'Microsoft Learn',
    description: 'Official Microsoft documentation search. No sign-in needed.',
    signIn: 'none',
    transport: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
    fields: [],
    defaultName: 'microsoft-learn',
  },
  {
    id: 'azure',
    title: 'Azure',
    description: 'Azure resources (Key Vault, storage, monitor, ...). Uses your Azure sign-in.',
    signIn: 'azure',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@azure/mcp@latest', 'server', 'start'],
    fields: [],
    defaultName: 'azure',
  },
  {
    id: 'playwright',
    title: 'Playwright (browser)',
    description: 'Headless Chromium for UI tests and screenshots (pre-installed in the image).',
    signIn: 'none',
    transport: 'stdio',
    command: 'playwright-mcp',
    args: ['--browser', 'chromium', '--headless', '--isolated', '--no-sandbox'],
    fields: [],
    defaultName: 'playwright',
  },
  {
    id: 'memory',
    title: 'Memory',
    description: 'Knowledge graph memory persisted on the data volume.',
    signIn: 'none',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: { MEMORY_FILE_PATH: '${data}/memory.json' },
    fields: [],
    defaultName: 'memory',
  },
];

const fill = (template: string, values: Record<string, string>): string => template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => values[key] ?? '');
const fillRecord = (rec: Record<string, string> | undefined, values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(rec ?? {})
      .map(([k, v]) => [k, fill(v, values)] as const)
      .filter(([, v]) => v !== ''),
  );

function instantiate(entry: CatalogTemplate, name: string, input: Record<string, string>): McpServerConfig {
  const values: Record<string, string> = {};
  for (const field of entry.fields) {
    const value = (input[field.key] ?? field.default ?? '').trim();
    if (field.required && !value) {
      throw new DemoHttpError(400, `${field.label} is required.`);
    }
    values[field.key] = value;
  }
  return {
    name,
    title: entry.title,
    description: entry.description,
    catalogId: entry.id,
    transport: entry.transport as McpServerConfig['transport'],
    command: entry.command,
    args: entry.args?.map((a) => fill(a, values)).filter((a) => a !== ''),
    url: entry.url ? fill(entry.url, values) : undefined,
    env: fillRecord(entry.env, values),
    headers: fillRecord(entry.headers, values),
    envTag: (values.envTag || 'none') as EnvTag,
    readOnly: entry.readOnly ?? false,
    toolAllow: [],
    toolDeny: [],
    oauth: entry.oauth ?? false,
    useGithubAuth: entry.useGithubAuth,
    enabled: true,
  };
}

// ---------- the servers ----------

const ts = (msAgo: number): string => new Date(ago(msAgo)).toISOString();
const log = (msAgo: number, line: string): string => `${ts(msAgo)} ${line}`;

function pgServer(env: 'dev' | 'stg' | 'prd', readOnly: boolean, connectedMs: number): DemoServer {
  const host = `payments-db-${env}.postgres.contoso.example`;
  const config: McpServerConfig = {
    name: `payments-db-${env}`,
    title: `Payments DB (${env})`,
    description: `Northwind payments database, ${env} environment.`,
    catalogId: 'postgres',
    transport: 'stdio',
    command: 'node',
    args: ['${builtin:postgres}'],
    env: { PGHOST: host, PGPORT: '5432', PGDATABASE: 'payments', PGUSER: ME.email, AZURE_USE_AAD: 'true', PG_READONLY: String(readOnly) },
    headers: {},
    envTag: env,
    readOnly,
    toolAllow: [],
    toolDeny: [],
    oauth: false,
    enabled: true,
    timeoutSec: 120,
  };
  return {
    config,
    state: 'connected',
    connectedAt: ago(connectedMs),
    tools: sqlTools(readOnly, 'PostgreSQL'),
    logs: [
      log(connectedMs + 2400, `[orrery-postgres] starting (read-only: ${readOnly})`),
      log(connectedMs + 2100, `[orrery-postgres] requesting an Entra ID token for ${ME.email} (scope https://ossrdbms-aad.database.windows.net/.default)`),
      log(connectedMs + 900, `[orrery-postgres] token acquired, expires in 59 min`),
      log(connectedMs + 400, `[orrery-postgres] connected to ${host}:5432/payments (PostgreSQL 16.4, sslmode=require)`),
      log(connectedMs, '[orrery-postgres] ready on stdio, 4 tools'),
      ...(env === 'prd' ? [log(2 * HOUR + 11 * MINUTE, '[orrery-postgres] refused: UPDATE is not allowed on a read-only server')] : []),
      log(35 * MINUTE, '[orrery-postgres] token refreshed, expires in 59 min'),
    ],
  };
}

const httpConfig = (name: string, title: string, url: string, envTag: EnvTag, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  name,
  title,
  catalogId: name,
  transport: 'http',
  url,
  env: {},
  headers: {},
  envTag,
  readOnly: false,
  toolAllow: [],
  toolDeny: [],
  oauth: false,
  enabled: true,
  ...extra,
});

const stdioConfig = (name: string, title: string, command: string, args: string[], extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  name,
  title,
  catalogId: name,
  transport: 'stdio',
  command,
  args,
  env: {},
  headers: {},
  envTag: 'none',
  readOnly: false,
  toolAllow: [],
  toolDeny: [],
  oauth: false,
  enabled: true,
  ...extra,
});

const servers = new Map<string, DemoServer>();

function seed(): void {
  const list: DemoServer[] = [
    pgServer('dev', false, 3 * HOUR + 4 * MINUTE),
    pgServer('stg', false, 3 * HOUR + 4 * MINUTE),
    pgServer('prd', true, 3 * HOUR + 3 * MINUTE),
    {
      config: {
        ...stdioConfig('mssql-legacy-stg', 'Legacy billing SQL Server (stg)', 'node', ['${builtin:mssql}'], {
          catalogId: 'mssql',
          description: 'The pre-2023 billing database still read by the invoice reconciliation.',
          env: {
            MSSQL_SERVER: 'legacy-sql-stg.corp.contoso.example,1433',
            MSSQL_DATABASE: 'LegacyBilling',
            MSSQL_AUTH: 'kerberos',
            MSSQL_DOMAIN: '${signin:windows.domain}',
            MSSQL_USER: '${signin:windows.user}',
            MSSQL_READONLY: 'true',
          },
          envTag: 'stg',
          readOnly: true,
          timeoutSec: 60,
        }),
      },
      state: 'failed',
      error:
        'Failed to connect to legacy-sql-stg.corp.contoso.example:1433 in 15000ms (ETIMEOUT)\nThe host did not answer: it is only reachable from the corporate network or VPN. Connect the VPN, then Reconnect.',
      tools: [],
      logs: [
        log(3 * HOUR + 5 * MINUTE, '[orrery-mssql] starting (auth: kerberos, read-only: true)'),
        log(3 * HOUR + 5 * MINUTE, '[orrery-mssql] kinit arivera@CORP.CONTOSO.EXAMPLE: ticket valid until 22:14'),
        log(3 * HOUR + 4 * MINUTE + 45_000, '[orrery-mssql] ConnectionError: Failed to connect to legacy-sql-stg.corp.contoso.example:1433 in 15000ms'),
        log(3 * HOUR + 4 * MINUTE + 44_000, '    at Connection.socketError (tedious/lib/connection.js:1374:28)'),
        log(3 * HOUR + 4 * MINUTE + 44_000, '[gateway] retrying in 30s (attempt 1/3)'),
        log(3 * HOUR + 4 * MINUTE + 14_000, '[gateway] retrying in 60s (attempt 2/3)'),
        log(3 * HOUR + 3 * MINUTE, '[gateway] giving up after 3 attempts; the other servers are not affected'),
      ],
    },
    {
      config: stdioConfig('azure-devops', 'Azure DevOps', 'npx', ['-y', '@azure-devops/mcp', ORG, '--authentication', 'azcli', '--domains', 'core', 'work', 'work-items', 'repositories', 'pipelines', 'search']),
      state: 'connected',
      connectedAt: ago(3 * HOUR + 2 * MINUTE),
      tools: ADO_TOOLS,
      logs: [
        log(3 * HOUR + 2 * MINUTE + 8000, 'npm notice: using cached @azure-devops/mcp@2.3.1'),
        log(3 * HOUR + 2 * MINUTE + 3000, `Azure DevOps MCP Server version : 2.3.1 (organization: ${ORG})`),
        log(3 * HOUR + 2 * MINUTE + 1000, `Using Azure CLI credentials for ${ME.email}`),
        log(3 * HOUR + 2 * MINUTE, 'Azure DevOps MCP Server running on stdio'),
      ],
    },
    {
      config: httpConfig('github', 'GitHub', 'https://api.githubcopilot.com/mcp/', 'none', { useGithubAuth: true, toolDeny: ['delete_repository', 'fork_repository'] }),
      state: 'connected',
      connectedAt: ago(3 * HOUR + 2 * MINUTE),
      tools: [...GITHUB_TOOLS, tool('delete_repository', 'Delete a repository.', { owner: 'string', repo: 'string' }, ['owner', 'repo']), tool('fork_repository', 'Fork a repository.', { owner: 'string', repo: 'string' }, ['owner', 'repo'])],
      logs: [log(3 * HOUR + 2 * MINUTE, '[gateway] http POST https://api.githubcopilot.com/mcp/ -> 200 (session 6f1d…e2a0, 16 tools)')],
    },
    {
      config: httpConfig('datadog', 'Datadog', 'https://mcp.datadoghq.com/v1/mcp', 'none', { oauth: true, description: 'Logs, APM and monitors of the Northwind services (site datadoghq.eu).' }),
      state: 'connected',
      connectedAt: ago(3 * HOUR + MINUTE),
      oauthSignedIn: true,
      tools: DATADOG_TOOLS,
      logs: [
        log(3 * HOUR + MINUTE + 1500, '[gateway] OAuth token for datadog refreshed (expires in 3600s)'),
        log(3 * HOUR + MINUTE, '[gateway] http POST https://mcp.datadoghq.com/v1/mcp -> 200 (10 tools)'),
      ],
    },
    {
      config: httpConfig('atlassian', 'Atlassian (Confluence, Jira)', 'https://mcp.atlassian.com/v1/mcp', 'none', { oauth: true, description: 'Confluence space NWPAY: technical test pages and runbooks.' }),
      state: 'needs-auth',
      error: 'Sign-in required: the Atlassian session expired 2 days ago. Click Sign in to authorize Orrery in your browser.',
      oauthSignedIn: false,
      tools: [],
      logs: [
        log(2 * DAY, '[gateway] OAuth refresh token rejected by https://auth.atlassian.com (invalid_grant)'),
        log(3 * HOUR + MINUTE, '[gateway] http POST https://mcp.atlassian.com/v1/mcp -> 401 Unauthorized (WWW-Authenticate: Bearer resource_metadata=...)'),
        log(3 * HOUR + MINUTE, '[gateway] atlassian needs an OAuth sign-in'),
      ],
    },
    {
      config: httpConfig('microsoft-learn', 'Microsoft Learn', 'https://learn.microsoft.com/api/mcp', 'none'),
      state: 'connected',
      connectedAt: ago(3 * HOUR + 2 * MINUTE),
      tools: LEARN_TOOLS,
      logs: [log(3 * HOUR + 2 * MINUTE, '[gateway] http POST https://learn.microsoft.com/api/mcp -> 200 (3 tools)')],
    },
    {
      config: stdioConfig('playwright', 'Playwright (browser)', 'playwright-mcp', ['--browser', 'chromium', '--headless', '--isolated', '--no-sandbox', '--secrets', '${data}/portal-secrets.env'], { timeoutSec: 600 }),
      state: 'connected',
      connectedAt: ago(52 * MINUTE),
      tools: PLAYWRIGHT_TOOLS,
      logs: [
        log(52 * MINUTE + 1200, 'Restarting: vendor portal secrets changed'),
        log(52 * MINUTE + 300, 'Chromium 131.0.6778.33 (headless shell)'),
        log(52 * MINUTE, 'Listening on stdio'),
      ],
    },
    {
      config: stdioConfig('azure', 'Azure', 'npx', ['-y', '@azure/mcp@latest', 'server', 'start', '--mode', 'namespace'], { toolDeny: ['role'] }),
      state: 'connected',
      connectedAt: ago(3 * HOUR),
      tools: AZURE_TOOLS,
      logs: [
        log(3 * HOUR + 6000, 'info: Azure MCP Server 1.4.0 starting (mode: namespace)'),
        log(3 * HOUR + 1000, `info: authenticated with AzureCliCredential as ${ME.email} (tenant contoso.example)`),
        log(3 * HOUR, 'info: 12 namespaces registered'),
      ],
    },
    {
      config: stdioConfig('memory', 'Memory', 'npx', ['-y', '@modelcontextprotocol/server-memory'], { env: { MEMORY_FILE_PATH: '${data}/memory.json' } }),
      state: 'connected',
      connectedAt: ago(3 * HOUR + 2 * MINUTE),
      tools: MEMORY_TOOLS,
      logs: [log(3 * HOUR + 2 * MINUTE, 'Knowledge Graph MCP Server running on stdio (42 entities, 67 relations)')],
    },
  ];
  for (const s of list) {
    servers.set(s.config.name, s);
  }
}
seed();

function status(s: DemoServer): McpStatus {
  const shown = s.state === 'connected' ? s.tools.filter((t) => visible(s.config, t)).length : 0;
  return {
    name: s.config.name,
    title: s.config.title ?? s.config.name,
    transport: s.config.transport,
    envTag: s.config.envTag,
    readOnly: s.config.readOnly,
    enabled: s.config.enabled,
    state: s.config.enabled ? s.state : 'disabled',
    error: s.config.enabled ? s.error : undefined,
    toolCount: shown,
    hiddenToolCount: s.state === 'connected' ? s.tools.length - shown : 0,
    connectedAt: s.state === 'connected' ? s.connectedAt : undefined,
    catalogId: s.config.catalogId,
    oauthSignedIn: s.config.oauth ? !!s.oauthSignedIn : undefined,
  };
}

function redact(cfg: McpServerConfig): McpServerConfig {
  const mask = (rec: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, SECRET_KEY.test(k) && v && !v.startsWith('${') ? MASK : v]));
  return { ...clone(cfg), env: mask(cfg.env), headers: mask(cfg.headers) };
}

function unredact(cfg: McpServerConfig, existing?: McpServerConfig): McpServerConfig {
  const keep = (rec: Record<string, string>, old: Record<string, string> = {}): Record<string, string> =>
    Object.fromEntries(Object.entries(rec ?? {}).filter(([k]) => k.trim()).map(([k, v]) => [k, v === MASK ? (old[k] ?? '') : v]));
  return { ...cfg, env: keep(cfg.env, existing?.env), headers: keep(cfg.headers, existing?.headers) };
}

function validate(input: Partial<McpServerConfig>): McpServerConfig {
  const name = String(input.name ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(name)) {
    throw new DemoHttpError(400, 'Name must be lowercase letters, digits, dot, dash or underscore');
  }
  const transport = input.transport ?? 'stdio';
  if (transport === 'stdio' && !input.command?.trim()) {
    throw new DemoHttpError(400, 'A stdio server needs a command');
  }
  if (transport !== 'stdio' && !/^https?:\/\//i.test(input.url ?? '')) {
    throw new DemoHttpError(400, 'An http/sse server needs an http(s) URL');
  }
  return {
    name,
    title: input.title || undefined,
    description: input.description,
    catalogId: input.catalogId,
    transport,
    command: transport === 'stdio' ? input.command?.trim() : undefined,
    args: transport === 'stdio' ? (input.args ?? []) : undefined,
    cwd: input.cwd,
    url: transport === 'stdio' ? undefined : input.url?.trim(),
    env: input.env ?? {},
    headers: input.headers ?? {},
    envTag: input.envTag ?? 'none',
    readOnly: !!input.readOnly,
    toolAllow: input.toolAllow ?? [],
    toolDeny: input.toolDeny ?? [],
    oauth: !!input.oauth,
    useGithubAuth: input.useGithubAuth,
    enabled: input.enabled !== false,
    timeoutSec: input.timeoutSec,
  };
}

function need(name: string): DemoServer {
  const s = servers.get(name);
  if (!s) {
    throw new DemoHttpError(404, 'Unknown server');
  }
  return s;
}

const publish = (s: DemoServer): void => emit('mcp', status(s));

/** Simulates the gateway (re)connecting a server: connecting now, then connected or waiting for a sign-in. */
function connect(s: DemoServer, delay = 1200 + Math.random() * 1200): void {
  if (!s.config.enabled) {
    s.state = 'disabled';
    publish(s);
    return;
  }
  const name = s.config.name;
  s.state = 'connecting';
  s.error = undefined;
  s.logs.push(log(0, `[gateway] connecting ${s.config.transport === 'stdio' ? `${s.config.command} ${(s.config.args ?? []).join(' ')}` : s.config.url}`));
  publish(s);
  void sleep(delay).then(() => {
    if (servers.get(name) !== s || s.state !== 'connecting') {
      return;
    }
    if (s.config.oauth && !s.oauthSignedIn) {
      s.state = 'needs-auth';
      s.error = `Sign-in required: click Sign in to authorize Orrery for ${s.config.title ?? name}.`;
      s.tools = [];
      s.logs.push(log(0, `[gateway] ${name} needs an OAuth sign-in`));
    } else {
      s.state = 'connected';
      s.connectedAt = Date.now();
      // Keeps the tools the server listed before, except SQL servers whose tools depend on the read-only flag.
      s.tools = s.tools.length && !sqlKind(s.config) ? s.tools : toolsFor(s.config);
      s.logs.push(log(0, `[gateway] connected, ${s.tools.length} tools`));
    }
    publish(s);
  });
}

// ---------- tool outputs ----------

const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const minutesAgoIso = (m: number): string => ts(m * MINUTE);

const login = (p: { email: string }): string => p.email.split('@')[0].replace('.', '-');

function sqlRows(serverName: string, sql: string): unknown {
  const s = sql.toLowerCase();
  const env = serverName.split('-').pop();
  if (s.includes('count(')) {
    if (s.includes('webhook')) {
      return [
        { status: 'delivered', count: 18234 },
        { status: 'retrying', count: 41 },
        { status: 'failed', count: 7 },
      ];
    }
    return [{ count: env === 'prd' ? 1284503 : 48211 }];
  }
  if (s.includes('refund')) {
    return [
      { id: 'rf_01JD8Q4M2Z', payment_id: 'pay_01JD7ZK3VA', amount_cents: 1250, currency: 'EUR', status: 'succeeded', reason: 'partial_return', created_at: minutesAgoIso(14) },
      { id: 'rf_01JD8P9C7N', payment_id: 'pay_01JD6X2B1Q', amount_cents: 4999, currency: 'USD', status: 'pending', reason: 'duplicate', created_at: minutesAgoIso(38) },
      { id: 'rf_01JD8M1H5T', payment_id: 'pay_01JD5V8R4E', amount_cents: 300, currency: 'CAD', status: 'succeeded', reason: 'partial_return', created_at: minutesAgoIso(95) },
      { id: 'rf_01JD8K6W0B', payment_id: 'pay_01JD5V8R4E', amount_cents: 18000, currency: 'CAD', status: 'rejected', reason: 'exceeds_captured_amount', created_at: minutesAgoIso(97) },
    ];
  }
  if (s.includes('webhook')) {
    return [
      { id: 90412, endpoint: 'https://hooks.northwind-coffee.example/payments', event: 'payment.captured', attempt: 3, status: 'retrying', next_attempt_at: minutesAgoIso(-4), last_error: '503 Service Unavailable' },
      { id: 90398, endpoint: 'https://erp.fabrikam-foods.example/webhooks/contoso', event: 'refund.succeeded', attempt: 1, status: 'delivered', next_attempt_at: null, last_error: null },
      { id: 90377, endpoint: 'https://api.tailspin-toys.example/pay-events', event: 'payment.failed', attempt: 6, status: 'failed', next_attempt_at: null, last_error: 'timeout after 10000ms' },
    ];
  }
  if (s.includes('invoice')) {
    return [
      { id: 'inv_2024_118842', customer_id: 'cus_4410', locale: 'fr-CA', template: 'invoice-fr', total_cents: 128900, status: 'sent', sent_at: minutesAgoIso(240) },
      { id: 'inv_2024_118843', customer_id: 'cus_1932', locale: 'de-DE', template: 'invoice-en', total_cents: 45000, status: 'sent', sent_at: minutesAgoIso(236) },
      { id: 'inv_2024_118851', customer_id: 'cus_0087', locale: 'en-US', template: 'invoice-en', total_cents: 9900, status: 'draft', sent_at: null },
    ];
  }
  if (s.includes('customer')) {
    return [
      { id: 'cus_4410', name: 'Northwind Coffee Roasters', country: 'CA', locale: 'fr-CA', created_at: '2023-03-14T09:12:00Z' },
      { id: 'cus_1932', name: 'Fabrikam Foods GmbH', country: 'DE', locale: 'de-DE', created_at: '2022-11-02T16:40:00Z' },
      { id: 'cus_0087', name: 'Tailspin Toys', country: 'US', locale: 'en-US', created_at: '2021-06-21T08:05:00Z' },
    ];
  }
  return [
    { id: 'pay_01JD7ZK3VA', customer_id: 'cus_4410', amount_cents: 5400, captured_cents: 5400, refunded_cents: 1250, currency: 'EUR', status: 'partially_refunded', created_at: minutesAgoIso(52) },
    { id: 'pay_01JD6X2B1Q', customer_id: 'cus_1932', amount_cents: 4999, captured_cents: 4999, refunded_cents: 0, currency: 'USD', status: 'captured', created_at: minutesAgoIso(180) },
    { id: 'pay_01JD5V8R4E', customer_id: 'cus_0087', amount_cents: 18000, captured_cents: 18000, refunded_cents: 300, currency: 'CAD', status: 'partially_refunded', created_at: minutesAgoIso(410) },
  ];
}

const PG_TABLES = [
  { table_schema: 'public', table_name: 'customers', table_type: 'BASE TABLE' },
  { table_schema: 'public', table_name: 'payments', table_type: 'BASE TABLE' },
  { table_schema: 'public', table_name: 'refunds', table_type: 'BASE TABLE' },
  { table_schema: 'public', table_name: 'invoices', table_type: 'BASE TABLE' },
  { table_schema: 'public', table_name: 'webhook_deliveries', table_type: 'BASE TABLE' },
  { table_schema: 'public', table_name: '__ef_migrations_history', table_type: 'BASE TABLE' },
  { table_schema: 'reporting', table_name: 'daily_settlements', table_type: 'VIEW' },
];

const COLUMNS: Record<string, [string, string, string, string | null][]> = {
  refunds: [
    ['id', 'text', 'NO', null],
    ['payment_id', 'text', 'NO', null],
    ['amount_cents', 'bigint', 'NO', null],
    ['currency', 'character(3)', 'NO', null],
    ['status', 'text', 'NO', "'pending'::text"],
    ['reason', 'text', 'YES', null],
    ['idempotency_key', 'uuid', 'NO', null],
    ['created_at', 'timestamp with time zone', 'NO', 'now()'],
  ],
  payments: [
    ['id', 'text', 'NO', null],
    ['customer_id', 'text', 'NO', null],
    ['amount_cents', 'bigint', 'NO', null],
    ['captured_cents', 'bigint', 'NO', '0'],
    ['refunded_cents', 'bigint', 'NO', '0'],
    ['currency', 'character(3)', 'NO', null],
    ['status', 'text', 'NO', null],
    ['created_at', 'timestamp with time zone', 'NO', 'now()'],
  ],
  webhook_deliveries: [
    ['id', 'bigint', 'NO', "nextval('webhook_deliveries_id_seq'::regclass)"],
    ['endpoint', 'text', 'NO', null],
    ['event', 'text', 'NO', null],
    ['attempt', 'integer', 'NO', '1'],
    ['status', 'text', 'NO', null],
    ['next_attempt_at', 'timestamp with time zone', 'YES', null],
    ['last_error', 'text', 'YES', null],
  ],
};

function githubOutput(t: string, args: Record<string, unknown>): unknown {
  const repo = String(args.repo ?? REPOS[0].name);
  switch (t) {
    case 'get_me':
      return { login: login(ME), name: ME.name, email: ME.email, company: '@contoso-dev', public_repos: 6, two_factor_authentication: true };
    case 'search_pull_requests':
    case 'list_pull_requests':
      return {
        total_count: 3,
        items: [
          { number: 214, title: `AB#${TASKS.refundApi.id} Add POST /refunds endpoint with partial amount validation`, repo: `${GITHUB_ORG}/payments-api`, user: login(ME), state: 'open', draft: false },
          { number: 87, title: `AB#${TASKS.invoiceLang.id} Pick the PDF template from the customer locale`, repo: `${GITHUB_ORG}/invoice-worker`, user: login(PEOPLE[1]), state: 'open', draft: false },
          { number: 142, title: 'Bump Polly to 8.4 and move to resilience pipelines', repo: `${GITHUB_ORG}/billing-bff`, user: login(PEOPLE[2]), state: 'open', draft: false },
        ],
      };
    case 'get_file_contents':
      return { path: String(args.path ?? 'README.md'), sha: '9b1c2d4', size: 1834, content: `# ${repo}\n\nPart of the Northwind payments platform, owned by the ${TEAM}.\n\n## Run locally\n\n    docker compose up -d\n    dotnet run --project src/Api\n` };
    case 'list_commits':
      return [
        { sha: 'a41f9c2', message: `AB#${TASKS.retryPolicy.id} feat: Exponential backoff for webhook retries`, author: PEOPLE[4].name, date: minutesAgoIso(300) },
        { sha: '7d02be1', message: `AB#${TASKS.refundApi.id} fix: Reject refunds above the captured amount`, author: ME.name, date: minutesAgoIso(1500) },
      ];
    default:
      return { ok: true, repository: `${GITHUB_ORG}/${repo}` };
  }
}

function toolOutput(server: DemoServer, t: string, args: Record<string, unknown>): string {
  const sql = sqlKind(server.config);
  if (sql) {
    const isPg = sql === 'postgres';
    switch (t) {
      case 'list_databases':
        return text(isPg ? [{ datname: 'payments' }, { datname: 'payments_audit' }, { datname: 'postgres' }] : [{ name: 'LegacyBilling' }, { name: 'master' }, { name: 'ReportServer' }]);
      case 'list_tables':
        return text(args.schema ? PG_TABLES.filter((r) => r.table_schema === args.schema) : PG_TABLES);
      case 'describe_table': {
        const cols = COLUMNS[String(args.table ?? '')] ?? COLUMNS.payments;
        return text(cols.map(([column_name, data_type, is_nullable, column_default]) => ({ column_name, data_type, is_nullable, column_default })));
      }
      default: {
        const rows = sqlRows(server.config.name, String(args.sql ?? 'select * from payments limit 3'));
        return text({ rowCount: (rows as unknown[]).length, rows });
      }
    }
  }
  switch (server.config.catalogId) {
    case 'azure-devops':
      if (t === 'wit_get_work_item') {
        const id = Number(args.id ?? TASKS.refundApi.id);
        const task = Object.values(TASKS).find((x) => x.id === id);
        const story = Object.values(STORIES).find((x) => x.id === id);
        return text({
          id,
          fields: {
            'System.Title': task?.title ?? story?.title ?? 'Investigate duplicate payment.captured webhooks',
            'System.WorkItemType': story ? 'User Story' : 'Task',
            'System.State': 'Active',
            'System.AreaPath': `${PROJECT}\\Payments`,
            'System.IterationPath': `${PROJECT}\\Sprint 42`,
            'System.AssignedTo': `${ME.name} <${ME.email}>`,
            'Microsoft.VSTS.Scheduling.RemainingWork': 6,
          },
          relations: task ? [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: `https://dev.azure.com/${ORG}/_apis/wit/workItems/${task.parent}` }] : [],
        });
      }
      if (t === 'core_list_projects') {
        return text([{ name: PROJECT, state: 'wellFormed' }, { name: 'Fabrikam Migration', state: 'wellFormed' }, { name: 'Platform Engineering', state: 'wellFormed' }]);
      }
      if (t === 'core_list_project_teams') {
        return text([TEAM, 'Platform Guild', 'Customer Experience'].map((name) => ({ name, projectName: PROJECT })));
      }
      return text({ count: 3, value: Object.values(TASKS).slice(0, 3).map((x) => ({ id: x.id, title: x.title, state: 'Active' })) });
    case 'github':
      return text(githubOutput(t, args));
    case 'datadog':
      if (t.includes('monitor')) {
        return text([
          { id: 8812301, name: '[payments-api] p95 latency above 800ms', status: 'OK' },
          { id: 8812307, name: '[invoice-worker] DLQ depth > 0', status: 'Alert', since: minutesAgoIso(26) },
          { id: 8812344, name: '[billing-bff] 5xx rate above 2%', status: 'OK' },
        ]);
      }
      return text({
        query: String(args.query ?? 'service:payments-api status:error env:stg'),
        count: 3,
        logs: [
          { timestamp: minutesAgoIso(4), service: 'invoice-worker', status: 'error', message: 'PdfTemplateNotFoundException: no template "invoice-pt-BR" (fallback disabled)', env: 'stg', trace_id: '4bf92f3577b34da6' },
          { timestamp: minutesAgoIso(9), service: 'payments-api', status: 'warn', message: 'Refund rf_01JD8K6W0B rejected: amount 18000 exceeds captured 18000 minus refunded 300', env: 'stg' },
          { timestamp: minutesAgoIso(17), service: 'payments-api', status: 'error', message: 'Webhook delivery 90377 failed after 6 attempts: timeout after 10000ms', env: 'stg' },
        ],
      });
    case 'atlassian':
      return text({
        results: [
          { id: '1638401', title: `Technical test - AB#${TASKS.refundApi.id} Partial refunds API`, space: 'NWPAY', lastModified: minutesAgoIso(60 * 26) },
          { id: '1572866', title: 'Runbook - Webhook retry storm', space: 'NWPAY', lastModified: minutesAgoIso(60 * 24 * 9) },
        ],
      });
    case 'microsoft-learn':
      return text([
        {
          title: 'Implement HTTP call retries with exponential backoff with Polly',
          url: 'https://learn.microsoft.com/dotnet/architecture/microservices/implement-resilient-applications/implement-http-call-retries-exponential-backoff-polly',
          excerpt: 'Retries with exponential backoff is a technique that retries an operation, with an exponentially increasing wait time, up to a maximum retry count...',
        },
        {
          title: 'Build resilient HTTP apps: Key development patterns',
          url: 'https://learn.microsoft.com/dotnet/core/resilience/http-resilience',
          excerpt: 'The Microsoft.Extensions.Http.Resilience package provides resilience mechanisms specifically for HttpClient...',
        },
      ]);
    case 'playwright':
      if (t === 'browser_navigate' || t === 'browser_snapshot') {
        return `### Page state\n- Page URL: ${String(args.url ?? 'https://portal.dev.northwind.contoso.example/payments')}\n- Page Title: Northwind customer portal\n- Page Snapshot:\n\`\`\`yaml\n- banner:\n  - link "Northwind" [ref=e2]\n  - button "Alex Rivera" [ref=e5]\n- main:\n  - heading "Payments" [level=1] [ref=e9]\n  - table [ref=e12]:\n    - row "pay_01JD7ZK3VA 54.00 EUR Partially refunded" [ref=e14]\n  - button "Refund" [ref=e21]\n\`\`\``;
      }
      return `Ran ${t}.`;
    case 'azure':
      if (t === 'subscription_list') {
        return text([
          { name: 'Northwind Payments (Dev)', id: '7c1e0a52-0000-4c4b-9f1e-000000000dev', state: 'Enabled', isDefault: true },
          { name: 'Northwind Payments (Stg)', id: '7c1e0a52-0000-4c4b-9f1e-000000000stg', state: 'Enabled', isDefault: false },
          { name: 'Northwind Payments (Prd)', id: '7c1e0a52-0000-4c4b-9f1e-000000000prd', state: 'Enabled', isDefault: false },
        ]);
      }
      return text({ status: 'Success', results: [{ name: 'rg-payments-dev', location: 'canadacentral' }, { name: 'rg-payments-shared', location: 'canadacentral' }] });
    case 'memory':
      return text({
        entities: [
          { name: 'payments-api', entityType: 'service', observations: ['Owns refunds and captures', 'Deployed by gitops-config pipeline 412/413'] },
          { name: 'Refund ledger', entityType: 'concept', observations: ['refunded_cents can never exceed captured_cents'] },
        ],
        relations: [{ from: 'payments-api', to: 'Refund ledger', relationType: 'maintains' }],
      });
    default:
      return text({ ok: true, tool: t, args });
  }
}

// ---------- audit log ----------

let auditId = 0;
const audit: AuditRow[] = [];

function pushAudit(row: Omit<AuditRow, 'id'>): void {
  audit.unshift({ ...row, id: ++auditId });
}

/** The gateway audit log, newest first. */
export function auditRows(limit: number, server?: string): AuditRow[] {
  return audit.filter((r) => !server || r.server === server).slice(0, limit);
}

function seedAudit(): void {
  const runImpl = 'run:impl-48211-k2m9';
  const runTest = 'run:test-48213-p7x1';
  const runMon = 'run:monitoring-stg-c4d8';
  const runChat = 'run:chat-r8t2';
  const auto = 'run:auto-dlq-watch-h3n5';
  const rows: [number, string, string, string, unknown, boolean, number, string?][] = [
    [26 * HOUR, 'azure-devops', 'wit_get_work_item', runImpl, { id: TASKS.refundApi.id, expand: 'relations' }, true, 412],
    [26 * HOUR - 20_000, 'azure-devops', 'wit_get_work_item', runImpl, { id: STORIES.refunds.id }, true, 388],
    [26 * HOUR - 90_000, 'github', 'get_file_contents', runImpl, { owner: GITHUB_ORG, repo: 'payments-api', path: 'src/Payments.Api/Refunds/RefundEndpoints.cs' }, true, 611],
    [26 * HOUR - 5 * MINUTE, 'payments-db-dev', 'describe_table', runImpl, { table: 'refunds' }, true, 96],
    [26 * HOUR - 6 * MINUTE, 'payments-db-dev', 'query', runImpl, { sql: 'SELECT status, count(*) FROM refunds GROUP BY status' }, true, 143],
    [25 * HOUR, 'microsoft-learn', 'microsoft_docs_search', runImpl, { query: 'ASP.NET Core minimal API validation problem details' }, true, 1290],
    [24 * HOUR, 'github', 'create_pull_request', runImpl, { owner: GITHUB_ORG, repo: 'payments-api', title: `AB#${TASKS.refundApi.id} Add POST /refunds endpoint with partial amount validation`, head: `AB#${TASKS.refundApi.id}`, base: 'main' }, true, 1874],
    [24 * HOUR - MINUTE, 'azure-devops', 'wit_update_work_item', runImpl, { id: TASKS.refundApi.id, updates: [{ path: '/fields/System.State', value: 'Resolved' }] }, true, 702],
    [20 * HOUR, 'atlassian', 'searchConfluenceUsingCql', runTest, { cloudId: '********', cql: `title ~ "AB#${TASKS.refundTest.id}"` }, false, 233, 'Sign-in required: the Atlassian session expired. Click Sign in on the MCP Servers page.'],
    [20 * HOUR - 2 * MINUTE, 'playwright', 'browser_navigate', runTest, { url: 'https://portal.dev.northwind.contoso.example/payments' }, true, 2210],
    [20 * HOUR - 3 * MINUTE, 'playwright', 'browser_fill_form', runTest, { fields: [{ name: 'Amount', value: '12.50' }, { name: 'Password', value: '********' }] }, true, 640],
    [20 * HOUR - 4 * MINUTE, 'datadog', 'search_datadog_logs', runTest, { query: 'service:payments-api env:dev @refund.id:rf_01JD8Q4M2Z', from: 'now-15m' }, true, 1533],
    [20 * HOUR - 5 * MINUTE, 'payments-db-dev', 'query', runTest, { sql: "SELECT id, amount_cents, status FROM refunds WHERE payment_id = 'pay_01JD7ZK3VA'" }, true, 88],
    [6 * HOUR, 'datadog', 'search_datadog_monitors', auto, { query: 'tag:team:payments status:alert' }, true, 902],
    [6 * HOUR - 30_000, 'azure', 'servicebus', auto, { command: 'queue peek', namespace: 'sb-northwind-stg', queue: 'invoice-render/$deadletterqueue' }, true, 1720],
    [2 * HOUR + 15 * MINUTE, 'payments-db-prd', 'query', runChat, { sql: "SELECT id, status, amount_cents FROM refunds WHERE created_at > now() - interval '1 day' AND status = 'pending'" }, true, 211],
    [2 * HOUR + 11 * MINUTE, 'payments-db-prd', 'query', runChat, { sql: "UPDATE refunds SET status = 'failed' WHERE id = 'rf_01JD8P9C7N'" }, false, 3, READ_ONLY_ERROR],
    [2 * HOUR + 10 * MINUTE, 'payments-db-prd', 'query', runChat, { sql: "SELECT id, status, updated_at FROM refunds WHERE id = 'rf_01JD8P9C7N'" }, true, 64],
    [3 * HOUR + 4 * MINUTE + 30_000, 'mssql-legacy-stg', 'query', runMon, { sql: 'SELECT TOP 20 InvoiceNo, Status FROM dbo.Invoices ORDER BY CreatedAt DESC' }, false, 15004, 'Failed to connect to legacy-sql-stg.corp.contoso.example:1433 in 15000ms (ETIMEOUT)'],
    [55 * MINUTE, 'datadog', 'search_datadog_logs', runMon, { query: 'env:stg status:error service:(payments-api OR invoice-worker)', from: 'now-1h' }, true, 1188],
    [54 * MINUTE, 'datadog', 'get_datadog_trace', runMon, { traceId: '4bf92f3577b34da6' }, true, 744],
    [53 * MINUTE, 'github', 'search_code', runMon, { query: `repo:${GITHUB_ORG}/invoice-worker PdfTemplateNotFoundException` }, true, 958],
    [52 * MINUTE, 'payments-db-stg', 'query', runMon, { sql: "SELECT locale, count(*) FROM invoices WHERE created_at > now() - interval '1 hour' GROUP BY locale" }, true, 133],
    [51 * MINUTE, 'memory', 'add_observations', runMon, { observations: [{ entityName: 'invoice-worker', contents: ['pt-BR template missing on stg since build 2024.11.3'] }] }, true, 12],
    [18 * MINUTE, 'azure-devops', 'wit_my_work_items', 'ui', { project: PROJECT, type: 'assignedtome' }, true, 530],
    [9 * MINUTE, 'github', 'pull_request_read', runChat, { method: 'get_status', owner: GITHUB_ORG, repo: 'invoice-worker', pullNumber: 87 }, true, 690],
    [4 * MINUTE, 'datadog', 'analyze_datadog_logs', runChat, { query: 'service:payments-api env:prd @http.status_code:>=500', groupBy: ['@http.url_details.path'], from: 'now-4h' }, true, 2031],
  ];
  rows.sort((a, b) => b[0] - a[0]);
  for (const [msAgo, server, t, source, args, ok, duration, error] of rows) {
    pushAudit({ ts: ago(msAgo), server, tool: t, source, args: JSON.stringify(args), ok: ok ? 1 : 0, duration_ms: duration, error });
  }
}
seedAudit();

// ---------- import / export ----------

interface RawServer {
  type?: string;
  command?: string;
  args?: unknown[];
  env?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, unknown>;
  disabled?: boolean;
}

const strRecord = (rec: Record<string, unknown> | undefined): Record<string, string> => Object.fromEntries(Object.entries(rec ?? {}).map(([k, v]) => [k, String(v)]));

function guessEnvTag(name: string): EnvTag {
  const n = name.toLowerCase();
  if (/(^|[-_ ])(prd|prod|production)($|[-_ ])/.test(n)) {
    return 'prd';
  }
  if (/(^|[-_ ])(stg|stage|staging)($|[-_ ])/.test(n)) {
    return 'stg';
  }
  if (/(^|[-_ ])(dev|development)($|[-_ ])/.test(n)) {
    return 'dev';
  }
  return /(^|[-_ ])local($|[-_ ])/.test(n) ? 'local' : 'none';
}

function parseImport(textIn: string): { list: McpServerConfig[]; warnings: string[] } {
  let parsed: { format?: string; servers?: unknown; mcpServers?: Record<string, RawServer> };
  try {
    parsed = JSON.parse(textIn.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'));
  } catch (e) {
    throw new DemoHttpError(400, `Could not import: ${(e as Error).message}`);
  }
  const warnings: string[] = [];
  if (Array.isArray(parsed.servers)) {
    const list = (parsed.servers as Partial<McpServerConfig>[]).map((s) => {
      const cfg = { ...stdioConfig(String(s.name ?? ''), String(s.title ?? s.name ?? ''), '', []), envTag: guessEnvTag(String(s.name ?? '')), ...s, env: strRecord(s.env), headers: strRecord(s.headers) } as McpServerConfig;
      const missing = [...Object.entries(cfg.env), ...Object.entries(cfg.headers)].filter(([k, v]) => SECRET_KEY.test(k) && !v).map(([k]) => k);
      if (missing.length) {
        warnings.push(`${cfg.name}: fill in ${missing.join(', ')} on the MCP Servers page (secrets are not exported).`);
      }
      return cfg;
    });
    return { list, warnings };
  }
  const raw = parsed.mcpServers ?? (parsed.servers as Record<string, RawServer> | undefined);
  if (!raw || typeof raw !== 'object') {
    throw new DemoHttpError(400, 'Could not import: no "mcpServers" or "servers" found');
  }
  const list = Object.entries(raw).map(([name, r]) => {
    const transport: McpServerConfig['transport'] = r.url ? (r.type === 'sse' ? 'sse' : 'http') : 'stdio';
    const args = (r.args ?? []).map(String);
    if (args.some((a) => /^[A-Za-z]:\\/.test(a))) {
      warnings.push(`${name}: Windows paths in the arguments were converted to the container paths.`);
    }
    return {
      name: name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-'),
      title: name,
      transport,
      command: r.command,
      args: args.map((a) => a.replace(/^[A-Za-z]:\\.*\\(postgres|mssql)[^\\]*\\(dist\\)?index\.js$/i, '${builtin:$1}')),
      url: r.url,
      env: strRecord(r.env),
      headers: strRecord(r.headers),
      envTag: guessEnvTag(name),
      readOnly: guessEnvTag(name) === 'prd',
      toolAllow: [],
      toolDeny: [],
      oauth: !!r.url && /atlassian|mcp\.notion|linear/i.test(r.url),
      enabled: !r.disabled,
    } satisfies McpServerConfig;
  });
  return { list, warnings };
}

/** Imports an MCP config text (Orrery export, Copilot CLI or VS Code format) the way the server does. */
export function importServers(textIn: string, overwrite: boolean): { added: string[]; skipped: string[]; warnings: string[] } {
  const { list, warnings } = parseImport(textIn);
  const added: string[] = [];
  const skipped: string[] = [];
  for (const imported of list) {
    let cfg: McpServerConfig;
    try {
      cfg = validate(imported);
    } catch (e) {
      warnings.push(`${imported.name || 'A server'}: skipped (${(e as Error).message})`);
      continue;
    }
    if (servers.has(cfg.name) && !overwrite) {
      skipped.push(cfg.name);
      continue;
    }
    upsert(cfg);
    added.push(cfg.name);
  }
  return { added, skipped, warnings };
}

function upsert(cfg: McpServerConfig): DemoServer {
  const existing = servers.get(cfg.name);
  const s: DemoServer = existing ?? { config: cfg, state: 'connecting', tools: [], logs: [] };
  s.config = cfg;
  s.oauthSignedIn = existing?.oauthSignedIn ?? false;
  servers.set(cfg.name, s);
  connect(s);
  return s;
}

/** Status of every server, as `GET /api/mcp` returns it. */
export function mcpStatusList(): McpStatus[] {
  return [...servers.values()].map(status);
}

// ---------- routes ----------

route('GET', '/api/mcp', () => mcpStatusList());
route('GET', '/api/mcp-catalog', (): CatalogEntry[] => CATALOG.map(({ id, title, description, signIn, transport, fields, defaultName }) => ({ id, title, description, signIn, transport, fields, defaultName })));

route('GET', '/api/mcp-export', () => ({
  format: 'orrery/mcp-servers',
  version: 1,
  exportedAt: new Date().toISOString(),
  servers: [...servers.values()].map(({ config }) => {
    const blank = (rec: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, SECRET_KEY.test(k) && !v.startsWith('${') ? '' : v]));
    return { ...config, env: blank(config.env), headers: blank(config.headers) };
  }),
}));

route('GET', '/api/mcp/:name', (req): { config: McpServerConfig; status: McpStatus; tools: McpTool[]; logs: string[]; oauthSignedIn: boolean } => {
  const s = need(req.params.name);
  return {
    config: redact(s.config),
    status: status(s),
    tools: (s.state === 'connected' ? s.tools : []).map((t) => ({
      name: t.name,
      description: t.description,
      visible: visible(s.config, t),
      inputSchema: { type: 'object', properties: Object.fromEntries(Object.entries(t.props ?? {}).map(([k, type]) => [k, { type }])), required: t.required ?? [] },
    })),
    logs: s.logs.slice(-100),
    oauthSignedIn: !!s.oauthSignedIn,
  };
});

route('PUT', '/api/mcp/:name', (req) => {
  const name = req.params.name;
  const existing = need(name);
  const incoming = { ...(req.body as McpServerConfig), name: (req.body as McpServerConfig).name ?? name };
  const cfg = validate(unredact(incoming, existing.config));
  if (cfg.name !== name) {
    if (servers.has(cfg.name)) {
      throw new DemoHttpError(409, `A server named ${cfg.name} already exists`);
    }
    servers.delete(name);
    emit('mcp', { name, removed: true });
    servers.set(cfg.name, existing);
  }
  existing.config = cfg;
  connect(existing);
  return status(existing);
});

route('POST', '/api/mcp', (req) => {
  const cfg = validate(req.body as McpServerConfig);
  if (servers.has(cfg.name)) {
    throw new DemoHttpError(409, `A server named ${cfg.name} already exists`);
  }
  return status(upsert(cfg));
});

route('POST', '/api/mcp/from-catalog', (req) => {
  const b = req.body as { catalogId: string; name?: string; values?: Record<string, string> };
  const entry = CATALOG.find((c) => c.id === b.catalogId);
  if (!entry) {
    throw new DemoHttpError(400, 'Unknown catalog entry');
  }
  const name = (b.name || entry.defaultName).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-');
  if (servers.has(name)) {
    throw new DemoHttpError(409, `A server named ${name} already exists`);
  }
  return status(upsert(validate(instantiate(entry, name, b.values ?? {}))));
});

route('POST', '/api/mcp-import', (req) => {
  const b = req.body as { text?: string; overwrite?: boolean };
  if (!b.text?.trim()) {
    throw new DemoHttpError(400, 'text is required');
  }
  return importServers(b.text, !!b.overwrite);
});

route('DELETE', '/api/mcp/:name', (req) => {
  servers.delete(req.params.name);
  emit('mcp', { name: req.params.name, removed: true });
  return { ok: true };
});

route('POST', '/api/mcp/:name/reconnect', (req) => {
  const s = need(req.params.name);
  connect(s);
  return status(s);
});

route('POST', '/api/mcp/:name/enabled', (req) => {
  const s = need(req.params.name);
  s.config = { ...s.config, enabled: !!(req.body as { enabled?: boolean }).enabled };
  if (s.config.enabled) {
    connect(s);
  } else {
    s.state = 'disabled';
    s.tools = [];
    s.logs.push(log(0, '[gateway] disabled'));
    publish(s);
  }
  return status(s);
});

const OAUTH_PAGE = (title: string): string =>
  `<!doctype html><meta charset="utf-8"><title>Signed in</title><body style="font-family:system-ui,sans-serif;padding:40px;color:#1f2937"><h2>Signed in</h2><p>${title} is connected to Orrery. You can close this tab.</p><p style="color:#6b7280;font-size:13px">Demo mode: no real sign-in happened.</p><script>setTimeout(()=>window.close(),3000)</script>`;

route('POST', '/api/mcp/:name/oauth/start', (req) => {
  const s = need(req.params.name);
  if (s.config.transport === 'stdio') {
    throw new DemoHttpError(400, `${s.config.name} does not use OAuth`);
  }
  s.logs.push(log(0, `[gateway] OAuth: authorization started for ${s.config.name}`));
  void sleep(3500).then(() => {
    if (servers.get(s.config.name) !== s) {
      return;
    }
    s.oauthSignedIn = true;
    s.config = { ...s.config, oauth: true };
    s.logs.push(log(0, '[gateway] OAuth: tokens received'));
    connect(s, 900);
  });
  return { url: URL.createObjectURL(new Blob([OAUTH_PAGE(s.config.title ?? s.config.name)], { type: 'text/html' })) };
});

route('POST', '/api/mcp/:name/oauth/forget', (req) => {
  const s = need(req.params.name);
  s.oauthSignedIn = false;
  s.logs.push(log(0, '[gateway] OAuth tokens forgotten'));
  connect(s);
  return { ok: true };
});

route('POST', '/api/mcp/:name/call', async (req) => {
  const s = need(req.params.name);
  const b = req.body as { tool?: string; args?: Record<string, unknown> };
  const t = String(b.tool ?? '');
  const args = b.args ?? {};
  const started = Date.now();
  const fail = (message: string): { content: { type: string; text: string }[]; isError: true } => {
    pushAudit({ ts: started, server: s.config.name, tool: t, source: 'ui', args: JSON.stringify(args), ok: 0, duration_ms: Date.now() - started, error: message });
    return { content: [{ type: 'text', text: message }], isError: true };
  };
  if (s.state !== 'connected') {
    return fail(s.error ?? `Server "${s.config.name}" is ${status(s).state}.`);
  }
  const info = s.tools.find((x) => x.name === t);
  if (!info) {
    return fail(`Tool "${t}" does not exist on server "${s.config.name}".`);
  }
  if (!visible(s.config, info)) {
    return fail(`Tool "${t}" is blocked by the server policy${s.config.readOnly ? ' (read-only server)' : ''}.`);
  }
  const sql = ['sql', 'query', 'statement'].map((k) => args[k]).find((v): v is string => typeof v === 'string');
  if (s.config.readOnly && sql !== undefined && sqlKind(s.config)) {
    const problem = readOnlySqlProblem(sql);
    if (problem) {
      return fail(problem);
    }
  }
  await sleep(150 + Math.random() * 500);
  const output = toolOutput(s, t, args);
  pushAudit({ ts: started, server: s.config.name, tool: t, source: 'ui', args: JSON.stringify(args), ok: 1, duration_ms: Date.now() - started });
  return { content: [{ type: 'text', text: output }] };
});

/** Ids handed to the Setup import-file endpoint; their content is what the mounted files would hold. */
export const IMPORT_FILES: Record<string, string> = {
  'mcp-config.json': JSON.stringify(
    {
      mcpServers: {
        'payments-db-dev': { command: 'node', args: ['C:\\tools\\mcp\\postgres\\dist\\index.js'], env: { PGHOST: 'payments-db-dev.postgres.contoso.example', PGDATABASE: 'payments' } },
        'snyk-scan': { command: 'snyk', args: ['mcp', '-t', 'stdio'], env: { SNYK_TOKEN: '' } },
      },
    },
    null,
    2,
  ),
  'vscode-mcp.json': JSON.stringify(
    {
      servers: {
        'reporting-db-stg': { type: 'stdio', command: 'node', args: ['C:\\tools\\mcp\\postgres\\dist\\index.js'], env: { PGHOST: 'reporting-db-stg.postgres.contoso.example', PGDATABASE: 'reporting', PG_READONLY: 'true' } },
        github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
      },
    },
    null,
    2,
  ),
};
