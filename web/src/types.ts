export type McpState = 'disabled' | 'connecting' | 'connected' | 'needs-auth' | 'failed';
export type EnvTag = 'none' | 'local' | 'dev' | 'stg' | 'prd';

export interface McpStatus {
  name: string;
  title?: string;
  transport: 'stdio' | 'http' | 'sse';
  envTag: EnvTag;
  readOnly: boolean;
  enabled: boolean;
  state: McpState;
  error?: string;
  toolCount: number;
  hiddenToolCount: number;
  connectedAt?: number;
  catalogId?: string;
  oauthSignedIn?: boolean;
}

export interface McpServerConfig {
  name: string;
  title?: string;
  description?: string;
  catalogId?: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  envTag: EnvTag;
  readOnly: boolean;
  toolAllow: string[];
  toolDeny: string[];
  oauth: boolean;
  useGithubAuth?: boolean;
  enabled: boolean;
  timeoutSec?: number;
}

export interface McpTool {
  name: string;
  description?: string;
  visible: boolean;
  inputSchema: Record<string, unknown>;
}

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
  signIn?: string;
  transport: string;
  fields: CatalogField[];
  defaultName: string;
}

export interface ToolActivity {
  id: string;
  title: string;
  category: string;
  status: string;
  detail?: string;
  output?: string;
  startedAt: number;
  endedAt?: number;
}

export interface ChatMessage {
  role: 'agent' | 'user' | 'system' | 'tool' | 'thought';
  text: string;
  ts: number;
  tool?: ToolActivity;
  /** File names of the images attached to a user message. */
  images?: string[];
}

export interface RunMeta {
  engine: string;
  model?: string;
  effort?: string;
  servers: string[];
  cwd: string;
  environment?: string;
  workItemId?: number;
  workItemUrl?: string;
  workItemTitle?: string;
  workItemType?: string;
  /** Story of a task run, so the sessions tree groups tasks under it. */
  workItemParent?: { id: number; title?: string; type?: string; url?: string };
  lastUserAt?: number;
  endedAt?: number;
  archived?: boolean;
  repo?: string;
  branch?: string;
  implementMode?: 'container' | 'local' | 'vscode';
  hostPath?: string;
  vscodeUrl?: string;
  workFolderUrl?: string;
  promptFile?: string;
  prUrl?: string;
  pageUrl?: string;
  outcome?: string;
  summary?: string;
  automationId?: string;
  progress?: { text: string; done?: number; total?: number };
  error?: string;
  agent?: string;
  forkOf?: string;
}

export interface RunSnapshot {
  id: string;
  kind: 'chat' | 'implement' | 'subtask' | 'test' | 'automation' | 'monitoring' | 'fix' | 'autopilot' | 'publish';
  title: string;
  status: string;
  meta: RunMeta;
  question?: string;
  permission?: { id: string; text: string };
  activity?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface SessionLeaf {
  id: string;
  kind: RunSnapshot['kind'];
  label: string;
  detail?: string;
  title: string;
  status: string;
  updatedAt: number;
  archived?: boolean;
  /** Chats forked from this one. */
  forks?: SessionLeaf[];
}

export interface SessionNode {
  key: string;
  label: string;
  type: 'group' | 'folder' | 'workItem' | 'automation';
  workItem?: { id: number; type?: string; url?: string };
  flow?: { id: string; status: string };
  children: SessionNode[];
  runs: SessionLeaf[];
  updatedAt: number;
  waiting: number;
  active: number;
  archived: boolean;
}

export interface ReleaseStatus {
  checkedAt: number;
  merged: number;
  untagged: number;
  releases: { repo: string; tag: string; stg: boolean; prd: boolean }[];
  stg: boolean;
  prd: boolean;
  /** Released, but its deploy subtask is not closed. */
  blink?: string;
}

export interface SignInStatus {
  github: { signedIn: boolean; user?: string; error?: string };
  azure: { signedIn: boolean; user?: string; tenant?: string; subscription?: string; error?: string };
  aws: { signedIn: boolean; mode?: AwsSignIn['mode']; account?: string; arn?: string; region?: string; error?: string };
  windows: { signedIn: boolean; user?: string; domain?: string; realm?: string; lastTicketAt?: number; error?: string };
}

/** AWS sign-in: static access keys, or IAM Identity Center (SSO) with a device code. */
export interface AwsSignIn {
  mode: 'keys' | 'sso';
  region: string;
  accessKeyId?: string;
  ssoStartUrl?: string;
  ssoRegion?: string;
  accountId?: string;
  roleName?: string;
}

export interface ConsoleState {
  id: string;
  kind: string;
  lines: string[];
  url?: string;
  code?: string;
  done: boolean;
  ok?: boolean;
}

export type TrackerKind = 'azure-devops' | 'jira' | 'github' | 'gitlab' | 'linear';

export interface TrackerArea {
  name: string;
  provider: TrackerKind;
  organization: string;
  project: string;
  team: string;
  areaPath: string;
  workItemTypes: string[];
  stateAfterPullRequest: string;
  /** People who approve production releases (PO/FA). */
  signOff?: PersonRef[];
}

export interface PersonRef {
  name: string;
  email: string;
}

export interface RepoConfig {
  name: string;
  url: string;
}

export type TestEnvironment = 'dev' | 'staging' | 'local';

export interface VendorPortal {
  id: string;
  name: string;
  vendor: string;
  instance: string;
  url: string;
  username: string;
  environments: TestEnvironment[];
  notes: string;
  passwordSet: boolean;
  totpSet: boolean;
}

export type AcpAgentId = 'copilot' | 'claude' | 'codex' | 'gemini' | 'custom';

export interface AcpAgentSettings {
  enabled?: boolean;
  command?: string;
  args?: string[];
  model?: string;
}

export type ApiPreset = 'openai' | 'azure-foundry' | 'anthropic' | 'ollama' | 'github-models' | 'openrouter' | 'lmstudio' | 'custom';

export type ApiAuthHeader = 'bearer' | 'api-key' | 'none';

export interface ApiConnection {
  id: string;
  name: string;
  preset: ApiPreset;
  endpoint: string;
  model: string;
  authHeader: ApiAuthHeader;
}

export interface EngineSettings {
  /** An ACP agent id, or `api:<connection id>`. */
  default: string;
  coder?: AcpAgentId;
  copilotModel?: string;
  acp?: Partial<Record<AcpAgentId, AcpAgentSettings>>;
  apis?: ApiConnection[];
}

export interface EngineInfo {
  id: string;
  label: string;
  kind: 'acp' | 'api';
  model?: string;
}

export interface AcpAgentInfo {
  id: AcpAgentId;
  label: string;
  docs: string;
  apiKeyEnv: string[];
  apiKeySet: boolean;
}

export interface ApiPresetInfo {
  label: string;
  endpoint: string;
  authHeader: ApiAuthHeader;
  model: string;
  help: string;
}

export interface SettingsView {
  engine: EngineSettings;
  engines: EngineInfo[];
  acpAgents: AcpAgentInfo[];
  apiPresets: Record<ApiPreset, ApiPresetInfo>;
  apiKeysSet: Record<string, boolean>;
  areas: TrackerArea[];
  activeArea: string;
  trackers: { kind: TrackerKind; label: string; tokenSet: boolean }[];
  jiraEmail: string;
  trackerServer: string | null;
  repos: RepoConfig[];
  git: { userName: string; userEmail: string };
  branchPrefix: string;
  maxReviewCycles: number;
  permissionLevel: 'strict' | 'balanced' | 'autonomous';
  burndownBackground: boolean;
  agents: string[];
  version: string;
  inContainer: boolean;
  hostWorkspace: string | null;
  publicUrl: string;
}

export interface WorkItem {
  id: number;
  /** How people refer to the item: AB#123, PROJ-123, #123, ENG-12. */
  key?: string;
  type: string;
  title: string;
  state: string;
  parentId?: number;
  iterationPath?: string;
  originalEstimate?: number;
  remainingWork?: number;
  completedWork?: number;
  assignedTo?: { name: string; email?: string };
  url: string;
  source: 'sprint' | 'backlog';
  context?: boolean;
  /** Tasks only: the actions the server allows on this task. */
  actions?: TaskActions;
}

export interface TaskActions {
  implement: boolean;
  test: TestEnvironment[];
  deploy: ('stg' | 'prd')[];
}

export interface Iteration {
  id: string;
  name: string;
  path?: string;
  timeFrame?: string;
  startDate?: string;
  finishDate?: string;
}

export interface WorkItemState {
  name: string;
  color?: string;
  category?: string;
}

export interface WorkItemSnapshot {
  area: string;
  team: { project: string; team: string; currentIterationName?: string };
  view: 'sprint' | 'backlog';
  iteration?: Iteration;
  iterations: Iteration[];
  items: WorkItem[];
  source?: 'rest' | 'mcp';
}

export type Trigger = { type: 'cron'; expr: string; timezone?: string } | { type: 'interval'; minutes: number } | { type: 'manual' };

export interface Automation {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: Trigger;
  prompt: string;
  agent?: string;
  engine?: string;
  servers: string[];
  writePolicy: 'deny' | 'ask' | 'allow';
  timeoutMinutes: number;
  concurrency: 'skip' | 'queue';
  webhookUrl?: string;
  lastRunAt?: number;
  lastRunId?: string;
  lastStatus?: string;
  nextRunAt?: number;
}

export type RabbitState = 'stopped' | 'starting' | 'running' | 'failed';
export type RabbitTapStatus = 'stopped' | 'connecting' | 'listening' | 'error';

export interface RabbitConnection {
  id: string;
  name: string;
  host: string;
  mgmtPort: number;
  amqpPort: number;
  username: string;
  tls: boolean;
  forward: { enabled: boolean; commands: string };
  passwordSet: boolean;
  state: RabbitState;
  error?: string;
  version?: string;
  startedAt?: number;
}

export interface RabbitQueue {
  name: string;
  vhost: string;
  messages?: number;
  consumers?: number;
  state?: string;
}

export interface RabbitExchange {
  name: string;
  vhost: string;
  type: string;
  durable?: boolean;
  auto_delete?: boolean;
}

export interface RabbitMessage {
  id: number;
  timestamp: number;
  exchange: string;
  routingKey: string;
  redelivered: boolean;
  size: number;
  properties: Record<string, unknown>;
  headers: Record<string, unknown>;
  format: 'json' | 'xml' | 'text' | 'binary';
  payload: string;
}
