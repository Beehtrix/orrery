import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { config } from './config.js';

// Published GitHub rates; the CLI reports credits in nano units (1e-9 credit).
const USD_PER_AI_CREDIT = 0.01;
const USD_PER_PREMIUM_REQUEST = 0.04;

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  premiumRequests: number;
  aiCredits: number;
}

export interface UsageSummary {
  since: string;
  sessions: number;
  totals: UsageTotals & { costUsd: number; premiumRequestsUsd: number };
  models: (UsageTotals & { model: string; name: string; costUsd: number })[];
  days: { day: string; tokens: number; costUsd: number }[];
}

interface UsageRecord {
  at: string;
  model: string;
  name: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  premium: number;
  nanoAiu: number;
}

const cache = new Map<string, { mtimeMs: number; size: number; records: UsageRecord[] }>();

const empty = (): UsageTotals => ({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  premiumRequests: 0,
  aiCredits: 0,
});

async function readRecords(file: string): Promise<UsageRecord[]> {
  const st = statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.records;
  }
  const records: UsageRecord[] = [];
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.includes('"session.usage_record"')) {
      continue;
    }
    try {
      const e = JSON.parse(line) as { timestamp?: string; data?: { usage?: { [k: string]: unknown } } };
      const u = e.data?.usage;
      if (!u || !e.timestamp) {
        continue;
      }
      const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      records.push({
        at: e.timestamp,
        model: String(u.model ?? 'unknown'),
        name: String(u.modelDisplayName ?? u.model ?? 'unknown'),
        input: n(u.inputTokens),
        output: n(u.outputTokens),
        cacheRead: n(u.cacheReadTokens),
        cacheWrite: n(u.cacheWriteTokens),
        reasoning: n(u.reasoningTokens),
        // Only user-initiated calls consume premium requests; agent follow-ups are free.
        premium: u.initiator === 'user' ? n(u.cost) : 0,
        nanoAiu: n((u.copilotUsage as { totalNanoAiu?: unknown } | undefined)?.totalNanoAiu),
      });
    } catch {
      // Partial line while the CLI is writing.
    }
  }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, records });
  return records;
}

function add(t: UsageTotals, r: UsageRecord): void {
  t.calls++;
  t.inputTokens += r.input;
  t.outputTokens += r.output;
  t.cacheReadTokens += r.cacheRead;
  t.cacheWriteTokens += r.cacheWrite;
  t.reasoningTokens += r.reasoning;
  t.premiumRequests += r.premium;
  t.aiCredits += r.nanoAiu / 1e9;
}

export interface SessionUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  aiCredits: number;
  costUsd: number;
  models: string[];
}

/**
 * What one Copilot CLI session consumed, read from its own records (`session-state/<id>/events.jsonl`).
 * Undefined when the session left none (another engine, or the CLI keeps its state elsewhere).
 */
export async function copilotSessionUsage(sessionId: string): Promise<SessionUsage | undefined> {
  if (!/^[\w-]{1,100}$/.test(sessionId)) {
    return undefined;
  }
  const file = path.join(config.copilotHome, 'session-state', sessionId, 'events.jsonl');
  if (!existsSync(file)) {
    return undefined;
  }
  const records = await readRecords(file);
  if (!records.length) {
    return undefined;
  }
  const totals = empty();
  for (const r of records) {
    add(totals, r);
  }
  return {
    calls: totals.calls,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    reasoningTokens: totals.reasoningTokens,
    aiCredits: totals.aiCredits,
    costUsd: totals.aiCredits * USD_PER_AI_CREDIT,
    models: [...new Set(records.map((r) => r.name))],
  };
}

/** Models and tokens of one Claude Code session, from its own log; undefined when there is none. */
export async function claudeSessionUsage(sessionId: string): Promise<{ models: string[]; total: number } | undefined> {
  if (!/^[\w-]{1,100}$/.test(sessionId)) {
    return undefined;
  }
  const root = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
  const dir = existsSync(root) ? readdirSync(root).find((d) => existsSync(path.join(root, d, `${sessionId}.jsonl`))) : undefined;
  if (!dir) {
    return undefined;
  }
  const answers = new Map<string, { model: string; total: number }>();
  for await (const line of createInterface({ input: createReadStream(path.join(root, dir, `${sessionId}.jsonl`), 'utf8'), crlfDelay: Infinity })) {
    try {
      const m = (JSON.parse(line) as { message?: { id?: string; model?: string; usage?: Record<string, unknown> } }).message;
      if (m?.id && m.usage && m.model && m.model !== '<synthetic>') {
        const n = (k: string): number => Number(m.usage?.[k] ?? 0) || 0;
        // One answer is logged several times as it streams; the last entry is the complete one.
        answers.set(m.id, { model: m.model, total: n('input_tokens') + n('output_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens') });
      }
    } catch {
      // Partial line while the CLI is writing.
    }
  }
  const all = [...answers.values()];
  return { models: [...new Set(all.map((a) => a.model))], total: all.reduce((s, a) => s + a.total, 0) };
}

/** Copilot CLI consumption (all sessions of this account on this host) since the start of the UTC month. */
export async function usageThisMonth(): Promise<UsageSummary> {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const sinceIso = since.toISOString();
  const dir = path.join(config.copilotHome, 'session-state');
  const totals = empty();
  const models = new Map<string, UsageTotals & { model: string; name: string }>();
  const days = new Map<string, { tokens: number; credits: number }>();
  let sessions = 0;
  const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
  for (const d of entries) {
    const file = path.join(dir, d.name, 'events.jsonl');
    if (!d.isDirectory() || !existsSync(file) || statSync(file).mtimeMs < since.getTime()) {
      continue;
    }
    const records = (await readRecords(file)).filter((r) => r.at >= sinceIso);
    if (records.length) {
      sessions++;
    }
    for (const r of records) {
      add(totals, r);
      const m = models.get(r.model) ?? { ...empty(), model: r.model, name: r.name };
      add(m, r);
      models.set(r.model, m);
      const day = r.at.slice(0, 10);
      const dd = days.get(day) ?? { tokens: 0, credits: 0 };
      dd.tokens += r.input + r.output;
      dd.credits += r.nanoAiu / 1e9;
      days.set(day, dd);
    }
  }
  return {
    since: sinceIso,
    sessions,
    totals: { ...totals, costUsd: totals.aiCredits * USD_PER_AI_CREDIT, premiumRequestsUsd: totals.premiumRequests * USD_PER_PREMIUM_REQUEST },
    models: [...models.values()].map((m) => ({ ...m, costUsd: m.aiCredits * USD_PER_AI_CREDIT })).sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls),
    days: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, tokens: v.tokens, costUsd: v.credits * USD_PER_AI_CREDIT })),
  };
}
