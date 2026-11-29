import type { EnvTag, McpServerConfig, McpTransport } from './types.js';

export interface CatalogField {
  key: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  default?: string;
  help?: string;
  options?: string[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  description: string;
  /** Which sign-in the server relies on, shown in the UI. */
  signIn?: 'azure' | 'aws' | 'github' | 'windows' | 'oauth' | 'keys' | 'none';
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  fields: CatalogField[];
  readOnly?: boolean;
  oauth?: boolean;
  useGithubAuth?: boolean;
  defaultName: string;
}

const envTagField: CatalogField = { key: 'envTag', label: 'Environment', default: 'none', options: ['none', 'local', 'dev', 'stg', 'prd'] };

export const CATALOG: CatalogEntry[] = [
  {
    id: 'postgres',
    title: 'PostgreSQL (built-in, read-only)',
    description: 'Query an (Azure) PostgreSQL database. Uses your Azure sign-in (Entra ID) or a password. Runs every query in a read-only transaction.',
    signIn: 'azure',
    transport: 'stdio',
    command: 'node',
    args: ['${builtin:postgres}'],
    env: {
      PGHOST: '{{host}}',
      PGPORT: '{{port}}',
      PGDATABASE: '{{database}}',
      PGUSER: '{{user}}',
      PGPASSWORD: '{{password}}',
      AZURE_USE_AAD: '{{aad}}',
      PG_READONLY: 'true',
    },
    fields: [
      { key: 'host', label: 'Host', required: true, help: 'e.g. myserver.postgres.database.azure.com' },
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
    env: {
      MSSQL_SERVER: '{{server}}',
      MSSQL_DATABASE: '{{database}}',
      MSSQL_AUTH: '{{auth}}',
      MSSQL_DOMAIN: '${signin:windows.domain}',
      MSSQL_USER: '{{user}}',
      MSSQL_PASSWORD: '{{password}}',
      MSSQL_READONLY: 'true',
    },
    fields: [
      { key: 'server', label: 'Server', required: true, help: 'host, host,port or host\\instance' },
      { key: 'database', label: 'Default database', default: 'master' },
      {
        key: 'auth',
        label: 'Authentication',
        default: 'windows',
        options: ['windows', 'kerberos', 'sql', 'aad'],
        help: 'windows = your Windows sign-in (like Trusted_Connection)',
      },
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
    fields: [{ key: 'organization', label: 'Organization', required: true }],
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
      'Open vulnerabilities of your Snyk projects through the Snyk REST API (what the Snyk UI and Analytics show): per repository (finds the pipeline targets named after it, e.g. Acme_Billing_Api and Acme_Billing_Api_Code) or for a list of project targets, like the Analytics "Issues detail" report. Needs a Snyk API token (Account settings > Auth token, or a service account token) or a Snyk CLI OAuth token.',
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
    description:
      'Snyk\'s own MCP server (`snyk mcp`): scans code checked out in the container (open source, code, IaC, containers). It cannot read existing Snyk reports; use "Snyk reports" for monitoring.',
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
    id: 'aws-api',
    title: 'AWS (API)',
    description: 'Any AWS API through the AWS CLI command set (awslabs.aws-api-mcp-server). Uses your AWS sign-in. Read-only unless you turn it off.',
    signIn: 'aws',
    transport: 'stdio',
    command: 'uvx',
    args: ['awslabs.aws-api-mcp-server@latest'],
    env: { AWS_REGION: '{{region}}', READ_OPERATIONS_ONLY: '{{readOnly}}' },
    fields: [
      { key: 'region', label: 'Region', default: 'us-east-1' },
      { key: 'readOnly', label: 'Read operations only', default: 'true', options: ['true', 'false'] },
      envTagField,
    ],
    defaultName: 'aws',
  },
  {
    id: 'aws-cloudwatch',
    title: 'AWS CloudWatch',
    description: 'CloudWatch logs, metrics and alarms (awslabs.cloudwatch-mcp-server). Uses your AWS sign-in.',
    signIn: 'aws',
    transport: 'stdio',
    command: 'uvx',
    args: ['awslabs.cloudwatch-mcp-server@latest'],
    env: { AWS_REGION: '{{region}}' },
    fields: [{ key: 'region', label: 'Region', default: 'us-east-1' }, envTagField],
    readOnly: true,
    defaultName: 'cloudwatch',
  },
  {
    id: 'aws-docs',
    title: 'AWS Documentation',
    description: 'Search and read the AWS documentation. No sign-in needed.',
    signIn: 'none',
    transport: 'stdio',
    command: 'uvx',
    args: ['awslabs.aws-documentation-mcp-server@latest'],
    env: { FASTMCP_LOG_LEVEL: 'ERROR' },
    fields: [],
    defaultName: 'aws-docs',
  },
  {
    id: 'gitlab',
    title: 'GitLab',
    description: 'GitLab remote MCP server: issues, merge requests, pipelines. Sign in with your GitLab account in the browser.',
    signIn: 'oauth',
    transport: 'http',
    url: '{{baseUrl}}/api/v4/mcp',
    fields: [{ key: 'baseUrl', label: 'GitLab URL', default: 'https://gitlab.com' }],
    oauth: true,
    defaultName: 'gitlab',
  },
  {
    id: 'linear',
    title: 'Linear',
    description: 'Linear remote MCP server: issues, projects, cycles. Sign in with your Linear account in the browser.',
    signIn: 'oauth',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    fields: [],
    oauth: true,
    defaultName: 'linear',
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

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => values[key] ?? '');
}

function fillRecord(rec: Record<string, string> | undefined, values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rec ?? {})
      .map(([k, v]) => [k, fill(v, values)] as const)
      .filter(([, v]) => v !== ''),
  );
}

/** Builds a server config from a catalog entry and the values the user entered. */
export function instantiate(entryId: string, name: string, input: Record<string, string>): McpServerConfig {
  const entry = CATALOG.find((e) => e.id === entryId);
  if (!entry) {
    throw new Error(`Unknown catalog entry ${entryId}`);
  }
  const values: Record<string, string> = {};
  for (const field of entry.fields) {
    const value = (input[field.key] ?? field.default ?? '').trim();
    if (field.required && !value) {
      throw new Error(`${field.label} is required.`);
    }
    values[field.key] = value;
  }
  const envTag = (values.envTag || 'none') as EnvTag;
  return {
    name,
    title: entry.title,
    description: entry.description,
    catalogId: entry.id,
    transport: entry.transport,
    command: entry.command,
    args: entry.args?.map((a) => fill(a, values)).filter((a) => a !== ''),
    url: entry.url ? fill(entry.url, values) : undefined,
    env: fillRecord(entry.env, values),
    headers: fillRecord(entry.headers, values),
    envTag,
    readOnly: entry.readOnly ?? false,
    toolAllow: [],
    toolDeny: [],
    oauth: entry.oauth ?? false,
    useGithubAuth: entry.useGithubAuth,
    enabled: true,
  };
}
