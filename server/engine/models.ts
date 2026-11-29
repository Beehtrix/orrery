import { paths } from '../config.js';
import type { AcpAgentId } from '../settings.js';
import { settings } from '../settings.js';
import { errorMessage } from '../util.js';
import { AcpSession } from './acp.js';
import { ACP_AGENTS, acpCommand, acpEnv, acpHasApiKey } from './agents.js';
import { engineSettings, isAcpEngine, markVerified } from './registry.js';
import { listApiModels, probeApiConnection } from './openai.js';

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  /** Copilot price category: low, medium, high, very_high. */
  price?: string;
  /** Reasoning effort levels; none when the model has no such setting. */
  efforts?: string[];
  defaultEffort?: string;
}

export type ModelPurpose = 'implement' | 'chat';

interface ModelCache {
  models: ModelInfo[];
  defaultId?: string;
  fetchedAt: number;
}

// v3: lists read from the maintained Claude Code and Codex adapters (the deprecated ones listed retired models).
const cacheKey = (engine: string): string => `engine.models.v3.${engine}`;
const LAST_KEY = 'engine.lastModels';
const MAX_AGE_MS = 12 * 3600_000;
// Agents add hints in brackets: claude-fable-5-2[1m].
const MODEL_ID = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;
// 'default' lets the agent decide (Claude Code); 'ultra' is Codex's level above max.
const EFFORTS = ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const inflight = new Map<string, Promise<ModelCache>>();

/** Starts a throwaway ACP session (no prompt, no MCP servers) to read the models the agent offers. */
async function fetchAcpModels(id: AcpAgentId): Promise<ModelInfo[] & { defaultId?: string }> {
  const def = ACP_AGENTS[id];
  const base = acpCommand(def);
  const session = new AcpSession({
    label: def.label,
    command: base.command,
    args: base.args,
    cwd: paths.workspace,
    env: acpEnv(def),
    mcpServers: [],
    authWithApiKey: acpHasApiKey(def),
    onEvent: () => undefined,
    onPermission: async () => false,
  });
  try {
    await session.start();
    const models: ModelInfo[] & { defaultId?: string } = session.availableModels.map((m) => ({
      id: m.modelId,
      name: m.name,
      description: m.description ?? undefined,
      price: typeof m._meta?.copilotPriceCategory === 'string' ? m._meta.copilotPriceCategory : undefined,
    }));
    models.defaultId = session.currentModelId;
    for (const m of models) {
      const effort = await session.effortsFor(m.id).catch(() => undefined);
      if (effort) {
        m.efforts = effort.levels;
        m.defaultEffort = effort.current;
      }
    }
    return models;
  } finally {
    session.dispose();
  }
}

async function fetchModels(engine: string): Promise<ModelCache> {
  let models: ModelInfo[] & { defaultId?: string };
  if (isAcpEngine(engine)) {
    models = await fetchAcpModels(engine);
  } else {
    const conn = engineSettings().apis?.find((c) => `api:${c.id}` === engine);
    if (!conn) {
      throw new Error(`Unknown engine ${engine}`);
    }
    models = (await listApiModels(conn)).map((id) => ({ id, name: id }));
    if (!models.length) {
      // No model list: a test completion with the configured model is the only proof the key works.
      await probeApiConnection(conn);
      models.push({ id: conn.model, name: conn.model });
    }
    models.defaultId = conn.model || models[0]?.id;
  }
  // An agent that is signed in but does not list its models is still connected: it runs with its own default.
  const cache = { models: [...models], defaultId: models.defaultId, fetchedAt: Date.now() };
  settings.set(cacheKey(engine), cache);
  return cache;
}

/** Models an engine offers, cached for 12 hours. */
export async function engineModels(engine: string, refresh = false): Promise<ModelCache & { error?: string }> {
  const cached = settings.get<ModelCache | null>(cacheKey(engine), null);
  if (cached && !refresh && Date.now() - cached.fetchedAt < MAX_AGE_MS) {
    return cached;
  }
  let pending = inflight.get(engine);
  if (!pending) {
    pending = fetchModels(engine).finally(() => inflight.delete(engine));
    inflight.set(engine, pending);
  }
  try {
    return await pending;
  } catch (e) {
    // A stale list is better than none (offline, sign-in expired).
    if (cached) {
      return { ...cached, error: errorMessage(e) };
    }
    throw e;
  }
}

export interface EngineCheck {
  ok: boolean;
  message: string;
  models: ModelInfo[];
  defaultId?: string;
  /** The failure looks like a missing sign-in or key, so the UI should ask for one. */
  needsSignIn: boolean;
}

const AUTH_FAILURE = /auth|sign.?in|log.?in|api.?key|credential|token|unauthori[sz]ed|forbidden|\b40[13]\b/i;

/**
 * Validates the connection of an engine by reading its models fresh, never from the cache:
 * an agent that is not signed in or an API key that is refused fails here, and the model list is stored on success.
 */
export async function checkEngine(engine: string): Promise<EngineCheck> {
  let pending = inflight.get(engine);
  if (!pending) {
    pending = fetchModels(engine).finally(() => inflight.delete(engine));
    inflight.set(engine, pending);
  }
  try {
    const list = await pending;
    markVerified(engine);
    const count = `${list.models.length} model${list.models.length === 1 ? '' : 's'}`;
    const message = list.models.length ? `Connected. ${count} available.` : 'Connected. The agent does not list its models and runs with its own default.';
    return { ok: true, message, models: list.models, defaultId: list.defaultId, needsSignIn: false };
  } catch (e) {
    const message = errorMessage(e);
    return { ok: false, message, models: [], needsSignIn: AUTH_FAILURE.test(message) };
  }
}

export function lastModels(): Partial<Record<ModelPurpose, string>> {
  return settings.get<Partial<Record<ModelPurpose, string>>>(LAST_KEY, {});
}

/** Validates a model against the engine's list (when known), without remembering it. */
export function checkModel(model: unknown, engine = 'copilot'): string | undefined {
  if (model === undefined || model === null || model === '') {
    return undefined;
  }
  const known = settings.get<ModelCache | null>(cacheKey(engine), null)?.models;
  if (typeof model !== 'string' || !MODEL_ID.test(model) || (known?.length && !known.some((m) => m.id === model))) {
    throw new Error(`Unknown model "${String(model).slice(0, 100)}". Pick one from the list.`);
  }
  return model;
}

/** Validates a model chosen in the UI against the engine's list (when known) and remembers it for next time. */
export function chooseModel(purpose: ModelPurpose, model: unknown, engine = 'copilot'): string | undefined {
  const checked = checkModel(model, engine);
  if (checked) {
    settings.set(LAST_KEY, { ...lastModels(), [purpose]: checked });
  }
  return checked;
}

/** A model of the engine's cached list; the engine default when none is given. */
function modelInfo(model: string | undefined, engine: string): ModelInfo | undefined {
  const cache = settings.get<ModelCache | null>(cacheKey(engine), null);
  return cache?.models.find((m) => m.id === (model ?? cache.defaultId));
}

/** Validates a reasoning effort chosen in the UI against the levels of the model (the engine default when none is given). */
export function chooseEffort(model: string | undefined, effort: unknown, engine = 'copilot'): string | undefined {
  if (effort === undefined || effort === null || effort === '') {
    return undefined;
  }
  const info = modelInfo(model, engine);
  if (typeof effort !== 'string' || !EFFORTS.includes(effort) || (info && !info.efforts?.includes(effort))) {
    throw new Error(`${info?.name ?? 'The model'} has no reasoning effort "${String(effort).slice(0, 20)}".`);
  }
  return effort;
}

/** The effort after switching to a model: the current one when the model offers it, else the model's default. */
export function effortAfterSwitch(model: string | undefined, current: string | undefined, engine = 'copilot'): string | undefined {
  const info = modelInfo(model, engine);
  if (!info) {
    return current;
  }
  return current && info.efforts?.includes(current) ? current : info.defaultEffort;
}
