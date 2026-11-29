import { one, run } from './db.js';
import type { TrackerArea } from './trackers/types.js';
import { decrypt, encrypt } from './vault.js';

export const settings = {
  get<T>(key: string, fallback: T): T {
    const row = one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
    if (!row) {
      return fallback;
    }
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown): void {
    if (value === undefined) {
      run('DELETE FROM settings WHERE key = ?', key);
      return;
    }
    run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  },
};

const undecryptable = new Set<string>();

/** Logs once per key: the value is there but not readable, which looks like "not set" to every caller. */
export function warnUndecryptable(key: string): void {
  if (!undecryptable.has(key)) {
    undecryptable.add(key);
    console.warn(`Cannot decrypt "${key}": the master key changed or the value is damaged. Enter it again in Settings.`);
  }
}

export const secrets = {
  get(key: string): string | undefined {
    const row = one<{ value: string }>('SELECT value FROM secrets WHERE key = ?', key);
    if (!row) {
      return undefined;
    }
    try {
      return decrypt(row.value);
    } catch {
      warnUndecryptable(key);
      return undefined;
    }
  },
  set(key: string, value: string | undefined): void {
    if (value === undefined || value === '') {
      run('DELETE FROM secrets WHERE key = ?', key);
      return;
    }
    run('INSERT INTO secrets(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, encrypt(value));
  },
  has(key: string): boolean {
    return one('SELECT 1 FROM secrets WHERE key = ?', key) !== undefined;
  },
};

export type { TrackerArea } from './trackers/types.js';

export interface RepoConfig {
  name: string;
  url: string;
}

/** Coding agents driven over the Agent Client Protocol. */
export type AcpAgentId = 'copilot' | 'claude' | 'codex' | 'gemini' | 'custom';

export interface AcpAgentSettings {
  enabled?: boolean;
  /** Overrides the default command (for example a local install path). */
  command?: string;
  args?: string[];
  model?: string;
}

/** OpenAI-compatible chat completion endpoints. */
export type ApiPreset = 'openai' | 'azure-foundry' | 'anthropic' | 'ollama' | 'github-models' | 'openrouter' | 'lmstudio' | 'custom';

export interface ApiConnection {
  id: string;
  name: string;
  preset: ApiPreset;
  /** Full chat completions URL. */
  endpoint: string;
  model: string;
  authHeader: 'bearer' | 'api-key' | 'none';
  /** Off until the connection was tested successfully; connections saved before this setting existed count as on. */
  enabled?: boolean;
}

export interface EngineSettings {
  /** An ACP agent id, or `api:<connection id>`. */
  default: string;
  /** ACP agent for coding runs (implement, review, test, tasking); defaults to the default engine when it is an agent. */
  coder?: AcpAgentId;
  /** Model of the Copilot CLI (other agents keep theirs in `acp`). */
  copilotModel?: string;
  acp?: Partial<Record<AcpAgentId, AcpAgentSettings>>;
  apis?: ApiConnection[];
}

export const defaults = {
  engine: { default: 'copilot' } as EngineSettings,
  areas: [] as TrackerArea[],
  repos: [] as RepoConfig[],
};
