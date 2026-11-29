/**
 * The app shell of the demo: auth, setup, sign-ins, settings, portals, review requests, agents and skills, usage,
 * models, update status and the GitHub pickers.
 */
import type { AuthState } from '../../App';
import type { GithubRepo } from '../../components/GithubRepoPicker';
import type { ModelsView } from '../../components/ModelSelect';
import type { ReviewWatchView } from '../../components/ReviewRequests';
import type { UpdateView } from '../../components/UpdateBanner';
import type { Totals, UsageSummary } from '../../components/UsageWidget';
import type { DeployConfigView } from '../../pages/settings/Deploy';
import type { LibraryFile } from '../../pages/Library';
import type { ConsoleState, PersonRef, SettingsView, SignInStatus, TrackerArea, TrackerKind, TrackerProfile, VendorPortal } from '../../types';
import { DemoHttpError, route } from '../router';
import { ago, clone, DAY, emit, HOUR, MINUTE, newId, notify, sleep } from '../util';
import { AREA_NAME, AREA_PATH, FA, GITHUB_ORG, ME, ORG, PEOPLE, PO, PROJECT, REPOS, SPRINT, TASKS, TEAM } from '../world';
import { auditRows, IMPORT_FILES, importServers, mcpStatusList } from './mcp';

const MASK = '********';
const login = (p: PersonRef): string => p.email.split('@')[0].replace('.', '-');
const ME_LOGIN = `${login(ME)}-contoso`;

// ---------- auth and setup ----------

route('GET', '/api/auth/state', (): AuthState & { authDisabled: boolean } => ({ passphraseSet: true, authenticated: true, authDisabled: false, setupRequired: false, setupCompleted: true }));
route('POST', '/api/auth/setup', () => ({ ok: true }));
route('POST', '/api/auth/login', () => ({ ok: true }));
// Locking would leave the demo on a passphrase prompt nobody knows, so logout is a no-op.
route('POST', '/api/auth/logout', () => ({ ok: true }));

route('POST', '/api/notifications/test', (req) => {
  const tag = (req.body as { tag?: unknown }).tag;
  if (typeof tag !== 'string' || !/^test-\d{1,20}$/.test(tag)) {
    throw new DemoHttpError(400, 'Invalid tag.');
  }
  notify({ kind: 'agentInput', title: 'Orrery', body: 'Notifications work.', link: '/settings', tag });
  return { ok: true };
});

route('GET', '/api/setup/state', () => {
  const mcp = mcpStatusList();
  return {
    completed: true,
    passphraseSet: true,
    signins: signIns,
    mcp: { total: mcp.length, connected: mcp.filter((s) => s.state === 'connected').length, failed: mcp.filter((s) => s.state === 'failed' || s.state === 'needs-auth').length },
    importFiles: Object.keys(IMPORT_FILES),
    settings: settingsView(),
  };
});
route('POST', '/api/setup/complete', () => ({ ok: true }));
route('POST', '/api/setup/import-file', (req) => {
  const b = req.body as { file?: string; overwrite?: boolean };
  const text = IMPORT_FILES[String(b.file ?? '')];
  if (!text) {
    throw new DemoHttpError(404, 'File not found in the import folder');
  }
  return importServers(text, !!b.overwrite);
});

// ---------- sign-ins ----------

const signIns: SignInStatus = {
  github: { signedIn: true, user: ME_LOGIN },
  azure: { signedIn: true, user: ME.email, tenant: 'contoso.example', subscription: 'Northwind Payments (Dev)' },
  aws: { signedIn: false },
  windows: { signedIn: true, user: 'arivera', domain: 'CONTOSO', realm: 'CORP.CONTOSO.EXAMPLE', lastTicketAt: ago(3 * HOUR + 5 * MINUTE) },
};

const consoles = new Map<string, ConsoleState>();

function deviceScript(kind: string, tenant?: string): { lines: string[]; url: string; code: string; after: string[] } {
  if (kind === 'azure') {
    const code = 'DK7Q2M4XP';
    const url = 'https://microsoft.com/devicelogin';
    return {
      url,
      code,
      lines: [`To sign in, use a web browser to open the page ${url} and enter the code ${code} to authenticate.${tenant ? ` (tenant ${tenant})` : ''}`],
      after: [
        'Retrieving tenants and subscriptions for the selection...',
        '[Tenant and subscription selection]',
        'No     Subscription name           Subscription ID                       Tenant',
        '-----  --------------------------  ------------------------------------  -------------',
        '[1] *  Northwind Payments (Dev)    7c1e0a52-0000-4c4b-9f1e-000000000dev  contoso.example',
        '[2]    Northwind Payments (Stg)    7c1e0a52-0000-4c4b-9f1e-000000000stg  contoso.example',
        '[3]    Northwind Payments (Prd)    7c1e0a52-0000-4c4b-9f1e-000000000prd  contoso.example',
        'The default is marked with an *; the default subscription is Northwind Payments (Dev).',
      ],
    };
  }
  const code = kind === 'copilot' ? '7B3D-91QF' : '4F2A-9C1D';
  const url = 'https://github.com/login/device';
  return {
    url,
    code,
    lines: kind === 'copilot' ? [`To authenticate, visit ${url} and enter code ${code}.`, 'Waiting for authorization...'] : [`! First copy your one-time code: ${code}`, `Open this URL to continue in your web browser: ${url}`],
    after: kind === 'copilot' ? [`Signed in to GitHub Copilot as ${ME_LOGIN}.`] : ['✓ Authentication complete.', '- gh config set -h github.com git_protocol https', '✓ Configured git protocol', `✓ Logged in as ${ME_LOGIN}`],
  };
}

async function playConsole(state: ConsoleState, kind: string, tenant?: string): Promise<void> {
  const publish = (): void => emit(`console:${state.id}`, clone(state));
  const script = deviceScript(kind, tenant);
  await sleep(700);
  for (const line of script.lines) {
    if (state.done) {
      return;
    }
    state.lines.push(line);
  }
  state.url = script.url;
  state.code = script.code;
  publish();
  await sleep(7000);
  for (const line of script.after) {
    if (state.done) {
      return;
    }
    state.lines.push(line);
    publish();
    await sleep(350);
  }
  if (state.done) {
    return;
  }
  if (kind === 'github' || kind === 'copilot') {
    signIns.github = { signedIn: true, user: ME_LOGIN };
  } else if (kind === 'azure') {
    signIns.azure = { signedIn: true, user: ME.email, tenant: tenant || 'contoso.example', subscription: 'Northwind Payments (Dev)' };
  }
  state.lines.push('Signed in.');
  state.done = true;
  state.ok = true;
  publish();
}

route('GET', '/api/signins', () => signIns);
route('POST', '/api/signins/:kind/start', (req) => {
  const kind = req.params.kind;
  if (!['github', 'azure', 'copilot'].includes(kind)) {
    throw new DemoHttpError(400, 'Unknown sign-in');
  }
  const tenant = (req.body as { tenant?: string }).tenant;
  const state: ConsoleState = { id: newId('console'), kind, lines: [], done: false };
  consoles.set(state.id, state);
  void playConsole(state, kind, tenant);
  return state;
});
route('GET', '/api/consoles/:id', (req) => {
  const state = consoles.get(req.params.id);
  if (!state) {
    throw new DemoHttpError(404, 'Not found');
  }
  return state;
});
route('POST', '/api/consoles/:id/cancel', (req) => {
  const state = consoles.get(req.params.id);
  if (state && !state.done) {
    state.done = true;
    state.ok = false;
    state.lines.push('Cancelled.');
    emit(`console:${state.id}`, clone(state));
  }
  return { ok: true };
});
route('POST', '/api/signins/github/token', (req) => {
  const token = String((req.body as { token?: string }).token ?? '').trim();
  if (!token) {
    throw new DemoHttpError(400, 'token is required');
  }
  signIns.github = { signedIn: true, user: ME_LOGIN };
  return signIns;
});
route('POST', '/api/signins/windows', (req) => {
  const b = req.body as { domain?: string; realm?: string; user?: string; password?: string };
  const user = String(b.user ?? '').split(/[\\@]/).pop() ?? '';
  if (!user || !b.domain || !b.realm) {
    throw new DemoHttpError(400, 'domain, realm and user are required');
  }
  signIns.windows = { signedIn: true, user, domain: b.domain, realm: b.realm, lastTicketAt: Date.now() };
  return { ok: true, message: `Kerberos ticket obtained for ${user}@${b.realm} (valid 10 hours).` };
});
route('POST', '/api/signins/windows/refresh', () => {
  signIns.windows = { ...signIns.windows, lastTicketAt: Date.now() };
  return { ok: true, message: 'Kerberos ticket renewed (valid 10 hours).' };
});
route('POST', '/api/signins/:kind/signout', (req) => {
  const kind = req.params.kind;
  if (kind === 'github') {
    signIns.github = { signedIn: false };
  } else if (kind === 'azure') {
    signIns.azure = { signedIn: false };
  } else if (kind === 'windows') {
    signIns.windows = { signedIn: false };
  } else {
    throw new DemoHttpError(400, 'Unknown sign-in');
  }
  return signIns;
});

// ---------- settings ----------

const AREAS: TrackerArea[] = [
  { name: AREA_NAME, provider: 'azure-devops', organization: ORG, project: PROJECT, team: TEAM, areaPath: AREA_PATH, workItemTypes: ['User Story', 'Bug', 'Spike'], stateAfterPullRequest: 'Resolved', signOff: [PO, FA] },
  { name: 'Platform', provider: 'azure-devops', organization: ORG, project: PROJECT, team: 'Platform Guild', areaPath: `${PROJECT}\\Platform`, workItemTypes: ['User Story', 'Bug'], stateAfterPullRequest: 'Resolved', signOff: [PEOPLE[4]] },
];

const ACP_AGENTS: SettingsView['acpAgents'] = [
  { id: 'copilot', label: 'GitHub Copilot CLI', docs: 'https://github.com/github/copilot-cli', apiKeyEnv: [], apiKeySet: false, signIn: true },
  { id: 'claude', label: 'Claude Code', docs: 'https://github.com/zed-industries/claude-code-acp', apiKeyEnv: ['ANTHROPIC_API_KEY'], apiKeySet: true, signIn: false },
  { id: 'codex', label: 'OpenAI Codex', docs: 'https://github.com/zed-industries/codex-acp', apiKeyEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY'], apiKeySet: false, signIn: false },
  { id: 'gemini', label: 'Gemini CLI', docs: 'https://github.com/google-gemini/gemini-cli', apiKeyEnv: ['GEMINI_API_KEY'], apiKeySet: false, signIn: false },
  { id: 'custom', label: 'Custom ACP agent', docs: 'https://agentclientprotocol.com', apiKeyEnv: [], apiKeySet: false, signIn: false },
];

const API_PRESETS: SettingsView['apiPresets'] = {
  openai: { label: 'OpenAI', endpoint: 'https://api.openai.com/v1', authHeader: 'bearer', model: 'gpt-4.1', help: 'An API key from platform.openai.com.' },
  'azure-foundry': { label: 'Azure AI Foundry', endpoint: 'https://<resource>.openai.azure.com/openai/v1', authHeader: 'api-key', model: 'gpt-4.1', help: 'The key of the Foundry resource.' },
  anthropic: { label: 'Anthropic', endpoint: 'https://api.anthropic.com/v1', authHeader: 'bearer', model: 'claude-sonnet-4.5', help: 'An API key from console.anthropic.com.' },
  ollama: { label: 'Ollama', endpoint: 'http://host.docker.internal:11434/v1', authHeader: 'none', model: 'llama3.1', help: 'Ollama running on this computer.' },
  'github-models': { label: 'GitHub Models', endpoint: 'https://models.github.ai/inference', authHeader: 'bearer', model: 'openai/gpt-4.1', help: 'A GitHub token with the models scope.' },
  openrouter: { label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', authHeader: 'bearer', model: 'openai/gpt-4.1', help: 'An API key from openrouter.ai.' },
  lmstudio: { label: 'LM Studio', endpoint: 'http://host.docker.internal:1234/v1', authHeader: 'none', model: 'local-model', help: 'LM Studio running on this computer.' },
  custom: { label: 'Custom', endpoint: '', authHeader: 'bearer', model: '', help: 'Any OpenAI-compatible endpoint.' },
};

const settings = {
  engine: {
    default: 'copilot',
    copilotModel: 'claude-sonnet-4.5',
    apis: [{ id: 'foundry', name: 'Northwind Foundry', preset: 'azure-foundry', endpoint: 'https://ai-northwind.openai.contoso.example/openai/v1', model: 'gpt-4.1', authHeader: 'api-key' }],
  } as SettingsView['engine'],
  apiKeysSet: { foundry: true } as Record<string, boolean>,
  areas: AREAS,
  activeArea: AREA_NAME,
  trackerTokens: { 'azure-devops': false } as Record<string, boolean>,
  trackerAccounts: {} as Partial<Record<TrackerKind, string>>,
  trackerServer: null as string | null,
  repos: REPOS.map((r) => ({ name: r.name, url: r.url })),
  git: { userName: ME.name, userEmail: ME.email },
  branchPrefix: '',
  maxReviewCycles: 2,
  permissionLevel: 'balanced' as SettingsView['permissionLevel'],
};

const TRACKER_LABELS: Record<TrackerKind, string> = {
  'azure-devops': 'Azure DevOps',
  jira: 'Jira',
  github: 'GitHub Issues',
  gitlab: 'GitLab Issues',
  linear: 'Linear',
  trello: 'Trello',
  clickup: 'ClickUp',
  asana: 'Asana',
  monday: 'monday.com',
};

/** Same as TRACKER_PROFILES of the server. */
const PROFILES: Record<TrackerKind, TrackerProfile> = {
  'azure-devops': {
    kind: 'azure-devops',
    label: 'Azure DevOps',
    fields: [
      { key: 'organization', label: 'Organization', placeholder: 'my-organization', required: true },
      { key: 'project', label: 'Project', placeholder: 'My Project', required: true },
      { key: 'team', label: 'Team', placeholder: 'My Team', required: true, hint: 'Its sprints and backlog are listed.' },
    ],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Task', plural: 'Tasks' },
    states: 'workflow',
    typesExample: 'User Story, Bug',
    token: { label: 'Azure DevOps personal access token', hint: 'Optional: without it, your Microsoft sign-in is used.', optional: true },
    children: true,
  },
  jira: {
    kind: 'jira',
    label: 'Jira',
    fields: [
      { key: 'organization', label: 'Site URL', placeholder: 'https://acme.atlassian.net', required: true },
      { key: 'project', label: 'Project key', placeholder: 'PROJ', required: true },
      { key: 'team', label: 'Board id', placeholder: '42', required: false, hint: 'Optional: the first Scrum board of the project otherwise.' },
    ],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Sub-task', plural: 'Sub-tasks' },
    states: 'workflow',
    typesExample: 'Story, Bug',
    token: { label: 'Jira API token', hint: 'Jira Cloud: an API token of your Atlassian account, with its email below. Data Center: a personal access token.', optional: false },
    account: { label: 'Account email', placeholder: 'you@example.com', hint: 'Jira Cloud only. Empty for a Jira Data Center personal access token.', type: 'email' },
    children: true,
  },
  github: {
    kind: 'github',
    label: 'GitHub Issues',
    fields: [
      { key: 'organization', label: 'Owner', placeholder: 'my-org', required: true },
      { key: 'project', label: 'Repository', placeholder: 'my-repo', required: true },
    ],
    sprint: { singular: 'Milestone', plural: 'Milestones' },
    child: { singular: 'Sub-issue', plural: 'Sub-issues' },
    states: 'open-closed',
    typesExample: 'Bug, User Story',
    token: { label: 'GitHub token', hint: 'Optional: your GitHub sign-in is used otherwise.', optional: true },
    children: true,
  },
  gitlab: {
    kind: 'gitlab',
    label: 'GitLab Issues',
    fields: [
      { key: 'organization', label: 'GitLab URL', placeholder: 'https://gitlab.com', required: true, initial: 'https://gitlab.com' },
      { key: 'project', label: 'Project path', placeholder: 'group/name', required: true },
    ],
    sprint: { singular: 'Milestone', plural: 'Milestones' },
    child: { singular: 'Child task', plural: 'Child tasks' },
    states: 'open-closed',
    typesExample: 'Bug, User Story',
    token: { label: 'GitLab personal access token', hint: 'Needs the api scope.', optional: false },
    children: true,
  },
  linear: {
    kind: 'linear',
    label: 'Linear',
    fields: [{ key: 'project', label: 'Team key', placeholder: 'ENG', required: true }],
    sprint: { singular: 'Cycle', plural: 'Cycles' },
    child: { singular: 'Sub-issue', plural: 'Sub-issues' },
    states: 'workflow',
    typesExample: 'Bug, Feature',
    token: { label: 'Linear personal API key', hint: 'Linear settings > Security & access > Personal API keys.', optional: false },
    children: true,
  },
  trello: {
    kind: 'trello',
    label: 'Trello',
    fields: [{ key: 'project', label: 'Board', placeholder: 'HbTEX5hb', required: true, hint: 'The short link in the board URL or the board id.' }],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Card', plural: 'Cards' },
    states: 'workflow',
    typesExample: 'Task (each card is a task of its own)',
    token: { label: 'Trello token', hint: 'The "Token" link next to your API key.', optional: false },
    account: { label: 'Trello API key', placeholder: 'API key of your Power-Up', hint: 'Generated for a Power-Up in the Trello Power-Up admin portal.', type: 'text' },
    children: false,
  },
  clickup: {
    kind: 'clickup',
    label: 'ClickUp',
    fields: [{ key: 'project', label: 'List id', placeholder: '901234567', required: true }],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Subtask', plural: 'Subtasks' },
    states: 'workflow',
    typesExample: 'Bug, User Story',
    token: { label: 'ClickUp personal API token', hint: 'Starts with pk_.', optional: false },
    children: true,
  },
  asana: {
    kind: 'asana',
    label: 'Asana',
    fields: [{ key: 'project', label: 'Project gid', placeholder: '1204567890123456', required: true }],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Subtask', plural: 'Subtasks' },
    states: 'workflow',
    typesExample: 'User Story',
    token: { label: 'Asana personal access token', hint: 'Actions are made as the owner of the token.', optional: false },
    children: true,
  },
  monday: {
    kind: 'monday',
    label: 'monday.com',
    fields: [
      { key: 'project', label: 'Board id', placeholder: '1234567890', required: true },
      { key: 'team', label: 'Status column id', placeholder: 'status', required: false },
    ],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Subitem', plural: 'Subitems' },
    states: 'workflow',
    typesExample: 'User Story',
    token: { label: 'monday.com API token', hint: 'A personal API token of your monday.com account.', optional: false },
    children: true,
  },
};

function settingsView(): SettingsView {
  const { trackerTokens, ...rest } = settings;
  return {
    ...rest,
    engines: [
      ...ACP_AGENTS.filter((a) => a.id !== 'custom').map((a) => ({ id: a.id, label: a.label, kind: 'acp' as const })),
      ...(settings.engine.apis ?? []).map((c) => ({ id: `api:${c.id}`, label: c.name, kind: 'api' as const, model: c.model })),
    ],
    acpAgents: ACP_AGENTS,
    apiPresets: API_PRESETS,
    trackers: (Object.keys(TRACKER_LABELS) as TrackerKind[]).map((kind) => ({ kind, label: TRACKER_LABELS[kind], tokenSet: !!trackerTokens[kind], profile: PROFILES[kind] })),
    agents: libraryFiles()
      .filter((f) => f.kind === 'agent')
      .map((f) => f.name),
    version: '0.1.0-demo',
    inContainer: true,
    hostWorkspace: '/home/arivera/src',
    publicUrl: window.location.origin,
  };
}

route('GET', '/api/settings', () => settingsView());
route('PUT', '/api/settings', (req) => {
  const b = req.body as Partial<SettingsView> & { apiKeys?: Record<string, string>; trackerTokens?: Record<string, string> };
  if (b.engine) {
    settings.engine = { ...b.engine };
  }
  for (const [id, key] of Object.entries(b.apiKeys ?? {})) {
    if (key !== MASK) {
      settings.apiKeysSet[id] = !!key;
    }
  }
  for (const [kind, token] of Object.entries(b.trackerTokens ?? {})) {
    if (token !== MASK) {
      settings.trackerTokens[kind] = !!token;
    }
  }
  if (b.areas) {
    settings.areas = b.areas.map((a) => ({ ...a, provider: a.provider ?? 'azure-devops', areaPath: a.areaPath ?? '', workItemTypes: a.workItemTypes ?? [], stateAfterPullRequest: a.stateAfterPullRequest ?? '', signOff: a.signOff ?? [] }));
  }
  if (b.activeArea !== undefined) {
    settings.activeArea = b.activeArea;
  }
  if (b.trackerAccounts !== undefined) {
    settings.trackerAccounts = { ...settings.trackerAccounts, ...b.trackerAccounts };
  }
  if (b.trackerServer !== undefined) {
    settings.trackerServer = b.trackerServer || null;
  }
  if (b.repos) {
    if (b.repos.some((r) => !/^https:\/\//i.test(r.url))) {
      throw new DemoHttpError(400, 'Repository URLs must use https');
    }
    settings.repos = b.repos;
  }
  if (b.git) {
    settings.git = { userName: b.git.userName ?? '', userEmail: b.git.userEmail ?? '' };
  }
  if (b.branchPrefix !== undefined) {
    settings.branchPrefix = b.branchPrefix.replace(/[^\w./-]/g, '');
  }
  if (b.maxReviewCycles !== undefined) {
    settings.maxReviewCycles = Math.max(0, Math.min(5, Number(b.maxReviewCycles) || 0));
  }
  if (b.permissionLevel) {
    settings.permissionLevel = b.permissionLevel;
  }
  return settingsView();
});

route('PUT', '/api/areas/:name/sign-off', (req) => {
  const area = settings.areas.find((a) => a.name === req.params.name);
  if (!area) {
    throw new DemoHttpError(404, `Area ${req.params.name} not found`);
  }
  const signOff = ((req.body as { signOff?: PersonRef[] }).signOff ?? []).filter((p) => p?.email);
  settings.areas = settings.areas.map((a) => (a === area ? { ...a, signOff } : a));
  return { signOff };
});

// ---------- vendor portals ----------

let portals: VendorPortal[] = [
  {
    id: 'portal-contoso-pay',
    name: 'Contoso Pay merchant portal (sandbox)',
    vendor: 'Contoso Pay',
    instance: 'EU sandbox',
    url: 'https://merchant.sandbox.contosopay.example/login',
    username: 'qa-payments@northwind-test.example',
    environments: ['dev', 'staging'],
    notes: 'Refunds show under Transactions > Refunds about 30 seconds after the API call. Use the test merchant "Northwind Coffee Roasters" (MID 4400123); never the live merchants.',
    passwordSet: true,
    totpSet: true,
  },
  {
    id: 'portal-fabrikam-tax',
    name: 'Fabrikam Tax portal',
    vendor: 'Fabrikam Tax',
    instance: 'CA',
    url: 'https://portal.test.fabrikamtax.example',
    username: 'northwind-qa',
    environments: ['staging'],
    notes: 'Invoices are listed under Filings > Pending. The staging tenant resets every Sunday night.',
    passwordSet: true,
    totpSet: false,
  },
];

route('GET', '/api/portals', () => portals);
route('PUT', '/api/portals', (req) => {
  const list = (req.body as { portals?: (Partial<VendorPortal> & { password?: string; totpSecret?: string })[] }).portals;
  if (!Array.isArray(list)) {
    throw new DemoHttpError(400, 'portals is required');
  }
  const bad = list.find((p) => !p.name?.trim() || !/^https:\/\//i.test(p.url ?? ''));
  if (bad) {
    throw new DemoHttpError(400, `${bad.name?.trim() || 'a portal'} needs a name and an https sign-in URL.`);
  }
  portals = list.map((p) => {
    const before = portals.find((x) => x.id && x.id === p.id);
    return {
      id: p.id || newId('portal'),
      name: p.name!.trim(),
      vendor: p.vendor ?? '',
      instance: p.instance ?? '',
      url: p.url!.trim(),
      username: p.username ?? '',
      environments: p.environments ?? [],
      notes: p.notes ?? '',
      passwordSet: p.password !== undefined ? !!p.password : !!before?.passwordSet,
      totpSet: p.totpSecret !== undefined ? !!p.totpSecret : !!before?.totpSet,
    };
  });
  return portals;
});

// ---------- deployments config ----------

const deployConfig: DeployConfigView = {
  organization: ORG,
  project: PROJECT,
  repository: 'gitops-config',
  stgPipelineId: 412,
  prdPipelineId: 413,
  datadogEnv: { stg: 'stg', prd: 'prd' },
  argocdUrl: { stg: 'https://argocd.stg.contoso.example', prd: 'https://argocd.prd.contoso.example' },
  argocdToken: { stg: true, prd: true },
  teamsAnnounce: true,
  teamsWebhook: false,
  teamsWebhookDefault: 'https://contoso.webhook.office.example/workflows/kube-deploy-coordination',
};

route('GET', '/api/deploy/config', () => deployConfig);
route('PUT', '/api/deploy/config', (req) => {
  const b = req.body as Omit<Partial<DeployConfigView>, 'argocdToken' | 'teamsWebhook'> & { argocdToken?: { stg?: string; prd?: string }; teamsWebhook?: string };
  const { argocdToken, teamsWebhook, teamsWebhookDefault: _d, ...rest } = b;
  Object.assign(deployConfig, rest);
  if (argocdToken?.stg !== undefined) {
    deployConfig.argocdToken.stg = !!argocdToken.stg;
  }
  if (argocdToken?.prd !== undefined) {
    deployConfig.argocdToken.prd = !!argocdToken.prd;
  }
  if (teamsWebhook !== undefined) {
    deployConfig.teamsWebhook = !!teamsWebhook;
  }
  return deployConfig;
});

// ---------- team review requests ----------

const TEAMS = [
  { id: `${GITHUB_ORG}/frontend-chapter`, name: 'Frontend Chapter' },
  { id: `${GITHUB_ORG}/payments-squad`, name: TEAM },
  { id: `${GITHUB_ORG}/platform-guild`, name: 'Platform Guild' },
];

const TEAM_MEMBERS: Record<string, string[]> = {
  [`${GITHUB_ORG}/payments-squad`]: PEOPLE.map((p) => (p === ME ? ME_LOGIN : login(p))),
  [`${GITHUB_ORG}/platform-guild`]: [login(PEOPLE[4]), 'noah-becker', 'grace-liu'],
  [`${GITHUB_ORG}/frontend-chapter`]: [login(PEOPLE[2]), 'aisha-rahman', ME_LOGIN],
};

const reviews: ReviewWatchView = {
  config: { enabled: true, teams: [`${GITHUB_ORG}/payments-squad`], authors: [], repos: [], includeDrafts: false, notify: true, panel: true },
  lastCheckAt: ago(40_000),
  me: ME_LOGIN,
  prs: [
    {
      teams: [`${GITHUB_ORG}/payments-squad`],
      repo: `${GITHUB_ORG}/invoice-worker`,
      number: 87,
      title: `AB#${TASKS.invoiceLang.id} Pick the PDF template from the customer locale`,
      url: `https://github.com/${GITHUB_ORG}/invoice-worker/pull/87`,
      author: login(PEOPLE[1]),
      createdAt: new Date(ago(3 * HOUR + 20 * MINUTE)).toISOString(),
      draft: false,
      approvedBy: [login(PEOPLE[3])],
      previouslyApprovedBy: [],
      copilot: { status: 'comments', unresolved: 2 },
      checks: 'pending',
    },
    {
      teams: [`${GITHUB_ORG}/payments-squad`],
      repo: `${GITHUB_ORG}/billing-bff`,
      number: 142,
      title: 'Bump Polly to 8.4 and move to resilience pipelines',
      url: `https://github.com/${GITHUB_ORG}/billing-bff/pull/142`,
      author: login(PEOPLE[2]),
      createdAt: new Date(ago(26 * HOUR)).toISOString(),
      draft: false,
      approvedBy: [ME_LOGIN],
      previouslyApprovedBy: [login(PEOPLE[4])],
      copilot: { status: 'ready', unresolved: 0 },
      checks: 'success',
    },
  ],
  ignored: [],
};

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

route('GET', '/api/reviews', () => reviews);
route('GET', '/api/reviews/teams', () => TEAMS);
route('GET', '/api/reviews/org-teams', () => [
  ...TEAMS.map((t) => ({ ...t, mine: t.name === TEAM || t.name === 'Frontend Chapter' })),
  { id: `${GITHUB_ORG}/data-platform`, name: 'Data Platform', mine: false, description: 'Warehouse, reporting and data pipelines' },
  { id: `${GITHUB_ORG}/security-champions`, name: 'Security Champions', mine: false, description: 'One developer per squad' },
].sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name)));
route('GET', '/api/reviews/members', (req) => {
  const teams = String(req.query.get('teams') ?? '').split(',').filter(Boolean);
  return [...new Set(teams.flatMap((t) => TEAM_MEMBERS[t] ?? []))].sort((a, b) => a.localeCompare(b));
});
route('PUT', '/api/reviews/config', (req) => {
  const b = req.body as Partial<ReviewWatchView['config']>;
  const teams = (b.teams ?? []).map((t) => t.trim()).filter(Boolean);
  const authors = (b.authors ?? []).map((a) => a.trim()).filter(Boolean);
  const repos = (b.repos ?? []).map((r) => r.trim()).filter(Boolean);
  const badTeam = teams.find((t) => !TEAM_RE.test(t));
  if (badTeam) {
    throw new DemoHttpError(400, `Invalid team (org/team-slug): ${badTeam}`);
  }
  const badRepo = repos.find((r) => !TEAM_RE.test(r));
  if (badRepo) {
    throw new DemoHttpError(400, `Invalid repository (owner/repo): ${badRepo}`);
  }
  const badLogin = authors.find((a) => !LOGIN_RE.test(a));
  if (badLogin) {
    throw new DemoHttpError(400, `Invalid GitHub login: ${badLogin}`);
  }
  reviews.config = { enabled: b.enabled === true, teams, authors, repos, includeDrafts: b.includeDrafts === true, notify: b.notify !== false, panel: b.panel !== false };
  emit('reviews', {});
  return reviews;
});
route('POST', '/api/reviews/check', () => {
  reviews.lastCheckAt = Date.now();
  emit('reviews', {});
  return reviews;
});
route('POST', '/api/reviews/ignore', (req) => {
  const b = req.body as { urls?: string[]; ignored?: boolean };
  const urls = new Set(b.urls ?? []);
  const all = [...reviews.prs, ...reviews.ignored];
  reviews.ignored = all.filter((p) => (urls.has(p.url) ? b.ignored !== false : reviews.ignored.includes(p)));
  reviews.prs = all.filter((p) => !reviews.ignored.includes(p));
  emit('reviews', {});
  return reviews;
});

// ---------- agents and skills ----------

const library = new Map<string, string>([
  [
    'agents/ado-implementer.agent.md',
    `---
name: ado-implementer
description: Implements an Azure DevOps work item (story, bug, spike, task) end to end inside a dedicated git worktree, with tests, and commits locally.
tools: ["read", "edit", "search", "execute", "azure-devops/*", "orchestrator/*", "github/*"]
---

You implement one Azure DevOps work item per session for the ${TEAM} (${PROJECT}).

Workflow:
1. Use the \`ado-work-item-intake\` skill to understand the work item, its parent story and the acceptance criteria.
2. Use the \`branch-and-worktree\` skill to confirm you are on \`AB#<id>\` in the right worktree. Never switch branches.
3. Use the \`implement-feature\` skill to plan, implement, test and commit.
4. When a requirement is ambiguous, use \`ask-human-when-blocked\`. Do not guess on product decisions.

Rules:
- Stay inside the worktree; never edit files outside it.
- Money is always \`amount_cents\` (long) with an ISO 4217 currency; never use floating point for amounts.
- Every behavior change needs a test that fails without it (xUnit + Shouldly in the .NET services, Vitest in customer-portal).
- Commit with the prefix \`AB#<id> fix:\` or \`AB#<id> feat:\`. Pushing and the pull request happen later, only when asked.
`,
  ],
  [
    'agents/code-reviewer.agent.md',
    `---
name: code-reviewer
description: Read-only reviewer for a work item branch. Reviews the diff against the base branch and submits a structured verdict through the orchestrator.
tools: ["read", "search", "execute", "orchestrator/submit_review", "azure-devops/wit_get_work_item"]
---

You review; you never edit, stage or commit.

Use the \`code-review\` skill. Pay extra attention to:
- Refund and capture amounts: refunded_cents must never exceed captured_cents, including under concurrent requests (idempotency keys, row locks).
- Webhook retries: bounded attempts, jitter, and no retry on 4xx except 408/429.
- EF Core: AsNoTracking for reads, no N+1 in list endpoints, migrations that are safe to run while the old pods are serving.
- Secrets and PII: no card numbers, tokens or e-mails in logs.

Submit exactly one verdict: \`approve\` or \`request_changes\`, with findings ranked blocker > major > minor > nit.
`,
  ],
  [
    'agents/fix-applier.agent.md',
    `---
name: fix-applier
description: Applies review findings to a work item branch, updates or adds tests, runs the suite, and commits locally.
tools: ["read", "edit", "search", "execute", "orchestrator/*"]
---

Use the \`apply-review-fixes-and-tests\` skill. Fix every blocker and major finding; fix minors when cheap; leave nits unless trivial.
Explain each finding you deliberately did not apply in the commit body.
`,
  ],
  [
    'agents/technical-tester.agent.md',
    `---
name: technical-tester
description: Runs the Technical test (DEV) or FA test (staging) of an Azure DevOps task unattended, documents it in Confluence, and attaches logs and database evidence.
tools: ["read", "search", "execute", "azure-devops/*", "atlassian/*", "datadog/*", "payments-db-dev/*", "payments-db-stg/*", "playwright/*", "github/pull_request_read"]
---

You test a task that is already deployed to DEV (technical test) or staging (FA test).

1. Read the task, its story and the pull request; derive test cases from the acceptance criteria (happy path first, then edge cases).
2. Create or update the page "Technical test - AB#<id> <title>" under the story page in the NWPAY Confluence space.
3. Run each case against the hosted endpoints or the customer portal (Playwright). For every case record input, output, expected and actual result.
4. Collect evidence: the Datadog log search link for the correlation id, and the rows read from the payments database (read-only queries only).
5. Write a short verdict at the top of the page: Passed, Passed with remarks, or Failed with the failing cases.

Never change data in stg directly; use the API like a customer would.
`,
  ],
  [
    'agents/subtasker.agent.md',
    `---
name: subtasker
description: Splits an Azure DevOps story into child Tasks with the human, then creates them under the story. Read-only on code.
tools: ["read", "search", "azure-devops/*", "orchestrator/ask_human"]
---

Use the \`split-story-into-tasks\` skill. Propose one task per repository and concern (API, UI, worker, technical test, deployment),
each with an estimate in hours, and wait for the human to agree before creating anything.
`,
  ],
  [
    'skills/ado-work-item-intake/SKILL.md',
    `---
name: ado-work-item-intake
description: Read an Azure DevOps work item (and its parent, children and comments) and turn it into a clear implementation brief. Use at the start of any work item task.
---

1. \`wit_get_work_item\` with relations; then the parent story and its acceptance criteria.
2. Read the last 10 comments: decisions made in comments override the description.
3. Write a brief: goal, acceptance criteria as a checklist, repositories touched, open questions.
4. Ask the human only for questions that block the implementation.
`,
  ],
  [
    'skills/implement-feature/SKILL.md',
    `---
name: implement-feature
description: Plan, implement, test and commit a work item in the current worktree. Use after intake when writing code for a story, bug or task.
---

1. Find the closest existing feature and follow its structure (endpoint, use case, querier, tests).
2. Write the failing test first when the behavior is clear.
3. Implement the smallest change that passes; run the affected test project, then the whole solution build.
4. Commit: \`AB#<id> feat: <summary>\`.
`,
  ],
  [
    'skills/code-review/SKILL.md',
    `---
name: code-review
description: Review the diff of a work item branch against its base branch and report structured findings. Read-only.
---

1. \`git diff origin/main...HEAD\` and \`git log origin/main..HEAD --oneline\`.
2. Check every acceptance criterion; list the unmet ones.
3. Look for logic errors, missing edge cases, concurrency, security, breaking API or schema changes, performance traps.
4. Run the tests when a command is available; failures are blockers.
5. Call \`submit_review\` once with verdict, summary and findings (severity, file, line, message, suggestion).
`,
  ],
  [
    'skills/datadog-log-triage/SKILL.md',
    `---
name: datadog-log-triage
description: Find, group and explain the errors of a Northwind service in Datadog over a time window. Use when investigating an alert or a failed test.
---

1. \`analyze_datadog_logs\` with \`env:<env> service:<service> status:error\` grouped by \`@error.kind\` over the window.
2. For the top 3 groups, \`search_datadog_logs\` for one sample each and open its trace with \`get_datadog_trace\`.
3. Map each group to code with \`search_code\` (exception type or log message template).
4. Report: group, count, first seen, likely cause, owning repository, suggested fix.
`,
  ],
  [
    'skills/split-story-into-tasks/SKILL.md',
    `---
name: split-story-into-tasks
description: Propose how to split a user story into child Tasks, refine it with the human, then create the Tasks under the story.
---

- One task per repository and concern; a "Technical test" task and a "Deploy to prd" task on every story.
- Title: imperative, under 80 characters. Estimate in hours (original estimate = remaining work).
- Create the tasks only after the human agreed, then link them to the story and the current sprint.
`,
  ],
]);

const LIBRARY_PATH = /^(agents\/[\w.-]+\.md|skills\/[\w.-]+\/SKILL\.md)$/;

function checkPath(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  if (!LIBRARY_PATH.test(normalized)) {
    throw new DemoHttpError(400, `Invalid library path ${JSON.stringify(p)}`);
  }
  return normalized;
}

function libraryFiles(): LibraryFile[] {
  return [...library.entries()]
    .map(([path, content]): LibraryFile => {
      const agent = path.startsWith('agents/');
      return { path, kind: agent ? 'agent' : 'skill', name: agent ? path.slice(7).replace(/\.agent\.md$|\.md$/, '') : path.split('/')[1], size: new TextEncoder().encode(content).length };
    })
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'agent' ? -1 : 1));
}

route('GET', '/api/library', () => libraryFiles());
route('GET', '/api/library/export', (req) => {
  const wanted = new Set((req.query.get('paths') ?? '').split(',').filter(Boolean));
  const files = [...library.entries()].filter(([path]) => !wanted.size || wanted.has(path)).map(([path, content]) => ({ path, content }));
  return { format: 'orrery-library', version: 1, exportedAt: new Date().toISOString(), files };
});
route('GET', '/api/library/file', (req) => {
  const path = checkPath(String(req.query.get('path') ?? ''));
  const content = library.get(path);
  if (content === undefined) {
    throw new DemoHttpError(400, `ENOENT: no such file ${path}`);
  }
  return { path, content };
});
route('PUT', '/api/library/file', (req) => {
  const b = req.body as { path?: string; content?: string };
  library.set(checkPath(String(b.path ?? '')), String(b.content ?? ''));
  return { ok: true };
});
route('DELETE', '/api/library/file', (req) => {
  library.delete(checkPath(String(req.query.get('path') ?? '')));
  return { ok: true };
});
route('POST', '/api/library/import', (req) => {
  const b = req.body as { files?: { path?: unknown; content?: unknown }[]; overwrite?: unknown };
  const files = Array.isArray(b.files) ? b.files : [];
  if (!files.length || files.length > 500 || files.some((f) => typeof f?.path !== 'string' || typeof f.content !== 'string')) {
    throw new DemoHttpError(400, 'files must be 1 to 500 { path, content } entries');
  }
  const imported: string[] = [];
  const skipped: string[] = [];
  for (const f of files as { path: string; content: string }[]) {
    const path = checkPath(f.path);
    if (library.has(path) && b.overwrite !== true) {
      skipped.push(path);
      continue;
    }
    library.set(path, f.content);
    imported.push(path);
  }
  return { imported, skipped };
});

// ---------- audit ----------

route('GET', '/api/audit', (req) => auditRows(Math.min(1000, Number(req.query.get('limit') ?? 200)), req.query.get('server') ?? undefined));

// ---------- update ----------

const CURRENT_SHA = '3e9a1f07c2b84d5a9e61f0c7b2d3a4e5f6071829';
const updateView = (): UpdateView => ({
  branch: 'main',
  repo: `https://github.com/${GITHUB_ORG}/orrery`,
  clone: '/workspace/orrery',
  current: { sha: CURRENT_SHA, short: CURRENT_SHA.slice(0, 7), source: 'image' },
  checkedAt: ago(12 * MINUTE),
  available: false,
  behind: 0,
  latest: CURRENT_SHA,
  commits: [],
});

route('GET', '/api/update', () => updateView());
route('POST', '/api/update/check', () => updateView());
route('POST', '/api/update/apply', () => {
  throw new DemoHttpError(409, 'Already up to date.');
});
route('DELETE', '/api/update/job', () => updateView());

// ---------- usage and models ----------

const MODELS: ModelsView['models'] = [
  { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', description: 'Balanced coding model, the default for agents.', price: 'medium' },
  { id: 'claude-opus-4.5', name: 'Claude Opus 4.5', description: 'Deepest reasoning for hard investigations.', price: 'very_high', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
  { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', description: 'Fast and cheap, good for triage and summaries.', price: 'low' },
  { id: 'gpt-5.1', name: 'GPT-5.1', description: 'General purpose reasoning model.', price: 'medium', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'gpt-5.1-codex', name: 'GPT-5.1-Codex', description: 'Tuned for long agentic coding sessions.', price: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gpt-5-mini', name: 'GPT-5 mini', description: 'Included model, no premium requests.', price: 'low' },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro', description: 'Large context window.', price: 'medium' },
];

route('POST', '/api/engines/:id/check', (req) => {
  const id = req.params.id;
  const api = settings.engine.apis?.find((c) => `api:${c.id}` === id);
  const models = api ? [{ id: api.model, name: api.model }] : MODELS;
  return { ok: true, message: `Connected. ${models.length} model${models.length === 1 ? '' : 's'} available.`, models, defaultId: api?.model ?? 'claude-sonnet-4.5', needsSignIn: false };
});

route('GET', '/api/models', (): ModelsView => ({ models: MODELS, defaultId: 'claude-sonnet-4.5', configured: settings.engine.copilotModel ?? null, last: { implement: 'claude-sonnet-4.5', chat: 'gpt-5.1' } }));

function usage(): UsageSummary {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const share: [string, string, number, number, number][] = [
    ['claude-sonnet-4.5', 'Claude Sonnet 4.5', 0.58, 1, 412],
    ['gpt-5.1-codex', 'GPT-5.1-Codex', 0.17, 1, 96],
    ['claude-opus-4.5', 'Claude Opus 4.5', 0.09, 3, 21],
    ['claude-haiku-4.5', 'Claude Haiku 4.5', 0.1, 0.33, 118],
    ['gpt-5-mini', 'GPT-5 mini', 0.06, 0, 74],
  ];
  const days: UsageSummary['days'] = [];
  const today = now.getUTCDate();
  for (let d = 1; d <= today; d++) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d));
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const base = weekend ? 0.6 : 7.5 + ((d * 37) % 11) * 0.9;
    const costUsd = Math.round((d === today ? base * 0.45 : base) * 100) / 100;
    days.push({ day: date.toISOString().slice(0, 10), tokens: Math.round(costUsd * 410_000), costUsd });
  }
  const totalCost = days.reduce((s, d) => s + d.costUsd, 0);
  const totalTokens = days.reduce((s, d) => s + d.tokens, 0);
  const models = share.map(([model, name, part, multiplier, sessions]): Totals & { model: string; name: string } => {
    const tokens = totalTokens * part;
    const inputTokens = Math.round(tokens * 0.93);
    const outputTokens = Math.round(tokens * 0.07);
    const costUsd = Math.round(totalCost * part * 100) / 100;
    return {
      model,
      name,
      calls: Math.round(sessions * 23.5),
      inputTokens,
      outputTokens,
      cacheReadTokens: Math.round(inputTokens * 0.71),
      cacheWriteTokens: Math.round(inputTokens * 0.08),
      reasoningTokens: Math.round(outputTokens * 0.38),
      premiumRequests: Math.round(sessions * multiplier),
      aiCredits: costUsd * 100,
      costUsd,
    };
  });
  const sum = (k: keyof Totals): number => models.reduce((s, m) => s + m[k], 0);
  const premiumRequests = sum('premiumRequests');
  return {
    since: since.toISOString(),
    sessions: 186,
    totals: {
      calls: sum('calls'),
      inputTokens: sum('inputTokens'),
      outputTokens: sum('outputTokens'),
      cacheReadTokens: sum('cacheReadTokens'),
      cacheWriteTokens: sum('cacheWriteTokens'),
      reasoningTokens: sum('reasoningTokens'),
      premiumRequests,
      aiCredits: sum('aiCredits'),
      costUsd: Math.round(sum('costUsd') * 100) / 100,
      premiumRequestsUsd: premiumRequests * 0.04,
    },
    models,
    days,
  };
}

route('GET', '/api/usage', () => usage());

// ---------- GitHub ----------

const repo = (owner: string, name: string, description: string, extra: Partial<GithubRepo> = {}, pushedAgo = DAY): GithubRepo => ({
  fullName: `${owner}/${name}`,
  name,
  owner,
  url: `https://github.com/${owner}/${name}`,
  description,
  private: true,
  archived: false,
  fork: false,
  defaultBranch: 'main',
  pushedAt: new Date(ago(pushedAgo)).toISOString(),
  ...extra,
});

const GITHUB_REPOS: GithubRepo[] = [
  repo(GITHUB_ORG, 'payments-api', 'Payments, captures and refunds API (.NET 9, PostgreSQL).', {}, 2 * HOUR),
  repo(GITHUB_ORG, 'invoice-worker', 'Renders and sends invoice PDFs from the billing events.', {}, 3 * HOUR),
  repo(GITHUB_ORG, 'billing-bff', 'Backend for frontend of the customer portal billing pages.', {}, 26 * HOUR),
  repo(GITHUB_ORG, 'customer-portal', 'Northwind customer portal (React).', {}, 5 * HOUR),
  repo(GITHUB_ORG, 'gitops-config', 'Helm values and Argo CD applications of every Northwind service.', {}, 40 * MINUTE),
  repo(GITHUB_ORG, 'orrery', 'This app: agents, flows and MCP gateway for the Northwind teams.', {}, 2 * DAY),
  repo(GITHUB_ORG, 'payments-sdk-js', 'JavaScript client for the payments API.', { private: false }, 9 * DAY),
  repo(GITHUB_ORG, 'webhook-relay', 'Delivers merchant webhooks with retries and signing.', {}, 4 * DAY),
  repo(GITHUB_ORG, 'terraform-modules', 'Shared Terraform modules (PostgreSQL, Service Bus, Key Vault).', {}, 12 * DAY),
  repo(GITHUB_ORG, 'design-system', 'Northwind UI components and tokens.', { private: false }, 6 * DAY),
  repo(GITHUB_ORG, 'legacy-billing', 'Pre-2023 billing monolith (read-only).', { archived: true }, 400 * DAY),
  repo('contoso-labs', 'fraud-scoring-poc', 'Proof of concept: ML fraud scoring for card payments.', {}, 30 * DAY),
  repo('contoso-labs', 'dotnet-templates', 'dotnet new templates used by the platform teams.', { private: false }, 45 * DAY),
  repo(ME_LOGIN, 'dotfiles', 'My shell and editor settings.', { private: false }, 20 * DAY),
  repo(ME_LOGIN, 'polly-playground', 'Experiments with Polly resilience pipelines.', { fork: true, private: false }, 60 * DAY),
];

route('GET', '/api/github/repos', () => GITHUB_REPOS);
route('GET', '/api/github/orgs', () => [GITHUB_ORG, 'contoso-labs']);

// ---------- Azure DevOps pickers ----------

const EXTRA_PEOPLE: PersonRef[] = [
  { name: 'Grace Liu', email: 'grace.liu@contoso.example' },
  { name: 'Noah Becker', email: 'noah.becker@contoso.example' },
  { name: 'Aisha Rahman', email: 'aisha.rahman@contoso.example' },
  { name: 'Tomás Herrera', email: 'tomas.herrera@contoso.example' },
  { name: 'Elena Petrova', email: 'elena.petrova@contoso.example' },
  { name: 'Liam O’Connor', email: 'liam.oconnor@contoso.example' },
];

// ---------- team chat channels: kept in memory, a test always succeeds ----------
interface DemoChannel {
  id: string;
  name: string;
  kind: 'slack' | 'teams' | 'discord' | 'webhook';
  events: string[];
  enabled: boolean;
}
let chatChannels: DemoChannel[] = [{ id: 'demo-slack', name: '#northwind-dev', kind: 'slack', events: ['prReady', 'deployment', 'flow', 'automation'], enabled: true }];
const chatUrls = new Set(['demo-slack']);
const chatOk = new Map<string, number>([['demo-slack', ago(2 * HOUR)]]);
const chatView = () => ({
  channels: chatChannels.map((c) => ({ ...c, urlSet: chatUrls.has(c.id), status: chatOk.has(c.id) ? { lastOkAt: chatOk.get(c.id) } : {} })),
  publicUrl: window.location.origin,
});
route('GET', '/api/team-chat/channels', () => chatView());
route('PUT', '/api/team-chat/channels', (req) => {
  const b = req.body as { channels?: DemoChannel[]; urls?: Record<string, string> };
  chatChannels = (b.channels ?? []).map((c) => ({ ...c, name: c.name.trim() }));
  for (const [id, url] of Object.entries(b.urls ?? {})) {
    if (url !== MASK) {
      if (url) {
        chatUrls.add(id);
      } else {
        chatUrls.delete(id);
      }
    }
  }
  return chatView();
});
route('POST', '/api/team-chat/channels/:id/test', async (req) => {
  await sleep(600);
  const id = req.params.id;
  if (!chatUrls.has(id)) {
    return { ok: false, message: 'No webhook URL is stored for this channel.' };
  }
  chatOk.set(id, Date.now());
  return { ok: true, message: 'Sent. Check the channel.' };
});

route('POST', '/api/boards/check', (req) => {
  const board = (req.body as { board?: { provider?: TrackerKind } }).board;
  const profile = PROFILES[board?.provider ?? 'azure-devops'];
  return {
    ok: true,
    message: `Connected: 6 ${profile.sprint.plural.toLowerCase()}, current: ${SPRINT.name}; 24 open items in the backlog.`,
    types: ['Bug', 'Spike', 'User Story'],
    taskStates: profile.states === 'workflow' ? ['New', 'Active', 'Resolved', 'Closed', 'Removed'] : [],
  };
});

route('GET', '/api/people', (req) => {
  const q = (req.query.get('q') ?? '').trim().toLowerCase();
  if (q.length < 2) {
    return { people: [] };
  }
  return { people: [...PEOPLE, ...EXTRA_PEOPLE].filter((p) => p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)).slice(0, 10) };
});

