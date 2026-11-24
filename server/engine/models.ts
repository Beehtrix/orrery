import { paths } from '../config.js';
import type { AcpAgentId } from '../settings.js';
import { settings } from '../settings.js';
import { errorMessage } from '../util.js';
import { AcpSession } from './acp.js';
import { ACP_AGENTS, acpCommand, acpEnv } from './agents.js';
import { engineSettings, isAcpEngine } from './registry.js';
import { listApiModels } from './openai.js';

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  /** Copilot price category: low, medium, high, very_high. */
  price?: string;
}

export type ModelPurpose = 'implement' | 'chat';

interface ModelCache {
  models: ModelInfo[];
  defaultId?: string;
  fetchedAt: number;
}

const cacheKey = (engine: string): string => `engine.models.${engine}`;
const LAST_KEY = 'engine.lastModels';
const MAX_AGE_MS = 12 * 3600_000;
const MODEL_ID = /^[A-Za-z0-9][\w.:/-]{0,99}$/;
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
    models.defaultId = conn.model;
  }
  if (!models.length) {
    throw new Error(`${engine} did not report any model.`);
  }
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

export function lastModels(): Partial<Record<ModelPurpose, string>> {
  return settings.get<Partial<Record<ModelPurpose, string>>>(LAST_KEY, {});
}

/** Validates a model chosen in the UI against the engine's list (when known) and remembers it for next time. */
export function chooseModel(purpose: ModelPurpose, model: unknown, engine = 'copilot'): string | undefined {
  if (model === undefined || model === null || model === '') {
    return undefined;
  }
  const known = settings.get<ModelCache | null>(cacheKey(engine), null)?.models;
  if (typeof model !== 'string' || !MODEL_ID.test(model) || (known && !known.some((m) => m.id === model))) {
    throw new Error(`Unknown model "${String(model).slice(0, 100)}". Pick one from the list.`);
  }
  settings.set(LAST_KEY, { ...lastModels(), [purpose]: model });
  return model;
}
