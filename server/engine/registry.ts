import { type AcpAgentId, type ApiConnection, type EngineSettings, defaults, settings } from '../settings.js';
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

/** Copilot counts as enabled until it is switched off; every other agent, once enabled in Settings. */
export function agentEnabled(s: EngineSettings, id: AcpAgentId): boolean {
  return id === 'copilot' ? s.acp?.copilot?.enabled !== false : !!s.acp?.[id]?.enabled;
}

/** API connections saved before the switch existed count as enabled. */
export function apiEnabled(c: ApiConnection): boolean {
  return c.enabled !== false;
}

/** Engines the app can use: enabled agents and enabled API connections. */
export function listEngines(): EngineInfo[] {
  const s = engineSettings();
  const acp = Object.values(ACP_AGENTS)
    .filter((d) => agentEnabled(s, d.id))
    .map((d): EngineInfo => ({ id: d.id, label: d.label, kind: 'acp', model: d.id === 'copilot' ? s.copilotModel : s.acp?.[d.id]?.model }));
  const apis = (s.apis ?? []).filter(apiEnabled).map((c): EngineInfo => ({ id: `api:${c.id}`, label: c.name, kind: 'api', model: c.model }));

  return [...acp, ...apis];
}

/** Every engine that is set up, enabled or not: the ones whose connection can be tested before they are switched on. */
export function configuredEngineIds(): EngineId[] {
  return [...Object.keys(ACP_AGENTS), ...(engineSettings().apis ?? []).map((c) => `api:${c.id}`)];
}

const VERIFIED_KEY = 'engine.verified';

/** A successful connection test, remembered until the engine is switched on with it. */
export function markVerified(engine: EngineId): void {
  settings.set(VERIFIED_KEY, { ...settings.get<Record<string, number>>(VERIFIED_KEY, {}), [engine]: Date.now() });
}

/**
 * An engine can only be switched on after its connection was tested successfully (signed in, or the API key accepted).
 * Throws for each engine that `next` enables and `prev` did not; the test result is used up by the switch.
 */
export function consumeVerified(prev: EngineSettings, next: EngineSettings): void {
  const verified = settings.get<Record<string, number>>(VERIFIED_KEY, {});
  const switchedOn: EngineId[] = [
    ...Object.keys(ACP_AGENTS).filter((id) => agentEnabled(next, id as AcpAgentId) && !agentEnabled(prev, id as AcpAgentId)),
    ...(next.apis ?? []).filter((c) => apiEnabled(c) && !(prev.apis ?? []).some((p) => p.id === c.id && apiEnabled(p))).map((c) => `api:${c.id}`),
  ];
  for (const id of switchedOn) {
    if (!verified[id]) {
      throw new Error(`Test the connection of "${id}" first: an engine is enabled once you are signed in or its API key works.`);
    }
  }
  if (switchedOn.length) {
    settings.set(VERIFIED_KEY, Object.fromEntries(Object.entries(verified).filter(([id]) => !switchedOn.includes(id))));
  }
}

/**
 * The engine of every AI feature: the default one set in Settings > Engines.
 * Throws when it is not usable, so a feature fails with a message that says where to fix it.
 */
export function defaultEngineId(): EngineId {
  const id = engineSettings().default;
  if (!listEngines().some((e) => e.id === id)) {
    throw new Error(`The default engine "${id}" is not enabled. Pick one in Settings > Engines.`);
  }
  return id;
}

/**
 * Coding runs (implement, review, test, tasking) need an agent with a shell and files: the default engine when it is one.
 * When the default is an API connection, which has no shell, the coding agent chosen in Settings stands in for it.
 */
export function codingAgent(): AcpAgentId {
  const s = engineSettings();
  const id = defaultEngineId();
  if (isAcpEngine(id)) {
    return id;
  }
  if (s.coder && isAcpEngine(s.coder) && agentEnabled(s, s.coder)) {
    return s.coder;
  }
  throw new Error(
    `These runs need a coding agent with a shell and the repository files, and the default engine (${id}) is an API connection. Choose an agent as the default engine, or set a coding agent in Settings > Engines.`,
  );
}

export function engineFor(id: EngineId | undefined): Engine {
  const wanted = id || defaultEngineId();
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
