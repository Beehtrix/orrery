import { config } from '../config.js';
import { agentInstructions, syncRepositoryInstructions } from '../library.js';
import { nugetEnv } from '../nuget.js';
import { consoleLogPath, liveBinDir } from '../runs/live.js';
import { type AcpAgentId, type AcpAgentSettings, type EngineSettings, defaults, secrets, settings } from '../settings.js';
import { githubToken } from '../signin/signin.js';
import { AcpSession, type AcpMcpServer } from './acp.js';
import type { Engine, EngineSession, EngineSessionOptions } from './types.js';

export interface AcpAgentDef {
  id: AcpAgentId;
  label: string;
  /** Command and arguments in the container image, where the agent is installed globally. */
  bin: { command: string; args: string[] };
  /** Outside the container: run the npm package through npx. */
  npx?: string;
  /** Command line flag that picks the model, when the agent has one. */
  modelFlag?: string;
  /** Environment variables the API key is passed in. */
  apiKeyEnv: string[];
  /** Environment variable that picks the model, when the agent reads one. */
  modelEnv?: string;
  /** The agent loads custom agents itself (`--agent <name>`). */
  agentFlag?: boolean;
  /** Command that signs the agent in with a device code, shown on the Sign-ins page. */
  login?: { command: string; args: string[] };
  docs: string;
}

export const ACP_AGENTS: Record<AcpAgentId, AcpAgentDef> = {
  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    bin: { command: config.copilotPath, args: ['--acp', '--stdio'] },
    modelFlag: '--model',
    apiKeyEnv: [],
    agentFlag: true,
    login: { command: config.copilotPath, args: ['login'] },
    docs: 'https://github.com/github/copilot-cli',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    // The maintained adapter; @zed-industries/claude-code-acp is deprecated and its bundled CLI defaults to a retired model.
    bin: { command: 'claude-agent-acp', args: [] },
    npx: '@agentclientprotocol/claude-agent-acp',
    apiKeyEnv: ['ANTHROPIC_API_KEY'],
    docs: 'https://github.com/agentclientprotocol/claude-agent-acp',
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    bin: { command: 'codex-acp', args: [] },
    npx: '@agentclientprotocol/codex-acp',
    apiKeyEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    docs: 'https://github.com/agentclientprotocol/codex-acp',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    bin: { command: 'gemini', args: ['--experimental-acp'] },
    npx: '@google/gemini-cli',
    modelFlag: '--model',
    apiKeyEnv: ['GEMINI_API_KEY'],
    docs: 'https://github.com/google-gemini/gemini-cli',
  },
  custom: {
    id: 'custom',
    label: 'Custom ACP agent',
    bin: { command: '', args: [] },
    apiKeyEnv: [],
    docs: 'https://agentclientprotocol.com',
  },
};

export const acpApiKeySecret = (id: AcpAgentId): string => `engine.${id}.apiKey`;

/** An API key is stored for the agent: the session signs in with it through the protocol. */
export const acpHasApiKey = (def: AcpAgentDef): boolean => def.apiKeyEnv.length > 0 && !!secrets.get(acpApiKeySecret(def.id));

function agentSettings(id: AcpAgentId): AcpAgentSettings {
  return settings.get<EngineSettings>('engine', defaults.engine).acp?.[id] ?? {};
}

/** Command and base arguments of an agent, honoring the user's override. */
export function acpCommand(def: AcpAgentDef): { command: string; args: string[] } {
  const own = agentSettings(def.id);
  if (own.command?.trim()) {
    return { command: own.command.trim(), args: own.args ?? [] };
  }
  if (def.npx && !config.inContainer) {
    return { command: 'npx', args: ['-y', def.npx, ...def.bin.args] };
  }
  return def.bin;
}

/** Process environment of an agent: the user's sign-in or API key, and the live console helper. */
export function acpEnv(def: AcpAgentDef, model?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, COPILOT_AUTO_UPDATE: 'false' };
  if (def.id === 'copilot') {
    const token = githubToken();
    if (token) {
      env.COPILOT_GITHUB_TOKEN = token;
    }
  }
  const key = secrets.get(acpApiKeySecret(def.id));
  if (key) {
    def.apiKeyEnv.forEach((name) => (env[name] = key));
  }
  if (model && def.modelEnv) {
    env[def.modelEnv] = model;
  }
  return env;
}

export function acpModel(def: AcpAgentDef, requested?: string): string | undefined {
  const engine = settings.get<EngineSettings>('engine', defaults.engine);
  return requested || (def.id === 'copilot' ? engine.copilotModel : engine.acp?.[def.id]?.model) || undefined;
}

/** Any ACP agent: sees MCP servers only through the app gateway, and the bridge as `orchestrator`. */
export function acpEngine(def: AcpAgentDef): Engine {
  return {
    id: def.id,
    label: def.label,
    createSession(o: EngineSessionOptions): EngineSession {
      syncRepositoryInstructions();
      const auth = [{ name: 'Authorization', value: `Bearer ${o.token}` }];
      const mcpServers: AcpMcpServer[] = [
        // Agent and skill files refer to the bridge as "orchestrator" and to the work tracker as "tracker".
        { type: 'http', name: 'orchestrator', url: `${config.internalUrl}/bridge/${o.runId}`, headers: auth },
        ...o.servers.map((name) => ({
          type: 'http' as const,
          name: o.aliases?.[name] ?? name,
          url: `${config.internalUrl}/mcp/${encodeURIComponent(name)}`,
          headers: auth,
        })),
      ];
      const model = acpModel(def, o.model);
      const env = acpEnv(def, model);
      if (process.platform !== 'win32') {
        // `orrery-live <command>` mirrors the command output to the run's live console.
        env.ORRERY_LIVE_LOG = consoleLogPath(o.runId);
        env.PATH = `${liveBinDir()}:${env.PATH ?? ''}`;
      }
      const base = acpCommand(def);
      if (!base.command) {
        throw new Error(`${def.label} has no command: set it in Settings > Engines.`);
      }
      const args = [...base.args];
      if (model && def.modelFlag) {
        args.push(def.modelFlag, model);
      }
      if (o.agent && def.agentFlag) {
        args.push('--agent', o.agent);
      }
      const preamble = o.agent && !def.agentFlag ? agentInstructions(o.agent) : undefined;
      return new AcpSession({
        label: def.label,
        command: base.command,
        args,
        cwd: o.cwd,
        env: { ...env, ...o.env },
        extraEnv: nugetEnv,
        mcpServers,
        authWithApiKey: acpHasApiKey(def),
        model: def.modelFlag || def.modelEnv ? undefined : model,
        reasoningEffort: o.effort,
        preamble,
        onEvent: o.onEvent,
        onPermission: o.onPermission,
        onLog: o.onLog,
        onUsage: o.onUsage,
        askPermission: o.askPermission,
      });
    },
  };
}
