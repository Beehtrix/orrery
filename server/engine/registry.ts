import { type AcpAgentId, type EngineSettings, defaults, settings } from '../settings.js';
import { ACP_AGENTS, acpEngine } from './agents.js';
import { apiEngine } from './openai.js';
import type { Engine, EngineId } from './types.js';

export interface EngineInfo {
  id: EngineId;
  label: string;
  kind: 'acp' | 'api';
  /** ACP agents load agent files and skills; API engines get the instructions as a system prompt. */
  model?: string;
}

export function engineSettings(): EngineSettings {
  return settings.get<EngineSettings>('engine', defaults.engine);
}

export function isAcpEngine(id: EngineId): id is AcpAgentId {
  return id in ACP_AGENTS;
}

/** Copilot is always offered; other ACP agents once enabled in Settings; every API connection. */
export function listEngines(): EngineInfo[] {
  const s = engineSettings();
  const acp = Object.values(ACP_AGENTS)
    .filter((d) => d.id === 'copilot' || s.acp?.[d.id]?.enabled)
    .map((d): EngineInfo => ({ id: d.id, label: d.label, kind: 'acp', model: d.id === 'copilot' ? s.copilotModel : s.acp?.[d.id]?.model }));
  const apis = (s.apis ?? []).map((c): EngineInfo => ({ id: `api:${c.id}`, label: c.name, kind: 'api', model: c.model }));

  return [...acp, ...apis];
}

/** Coding runs (implement, review, test, tasking) need an agent with a shell and files: the default engine when it is one, else Copilot. */
export function codingAgent(): AcpAgentId {
  const s = engineSettings();
  if (s.coder && isAcpEngine(s.coder) && (s.coder === 'copilot' || s.acp?.[s.coder]?.enabled)) {
    return s.coder;
  }
  return isAcpEngine(s.default) ? s.default : 'copilot';
}

export function engineFor(id: EngineId | undefined): Engine {
  const wanted = id || engineSettings().default;
  if (isAcpEngine(wanted)) {
    return acpEngine(ACP_AGENTS[wanted]);
  }
  const conn = wanted.startsWith('api:') ? engineSettings().apis?.find((c) => `api:${c.id}` === wanted) : undefined;
  if (conn) {
    return apiEngine(conn);
  }
  throw new Error(`Unknown engine "${wanted}". Pick one in Settings > Engines.`);
}

/** A valid engine id from user input, or undefined for the default. */
export function parseEngineId(value: unknown): EngineId | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  if (!listEngines().some((e) => e.id === value)) {
    throw new Error(`Unknown engine "${value.slice(0, 60)}".`);
  }

  return value;
}
