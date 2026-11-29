import { claudeSessionUsage, copilotSessionUsage } from '../usage.js';
import type { EngineSession, PermissionCall, SessionEvent, UsageReport } from '../engine/types.js';
import type { SessionTap } from '../runs/manager.js';
import { estimateCost, totalTokens } from './analysis.js';
import { EventLog } from './store.js';
import type { CandidateRecord } from './types.js';

const LOG_LINE = 600;

/**
 * Watches one candidate's engine sessions and keeps its numbers: tokens, cost, tool calls, permission denials, timings.
 * Every observation is also appended to the candidate's event log at once, so nothing is lost if the app stops.
 */
export class CandidateRecorder {
  readonly log: EventLog;
  private readonly tools = new Map<string, { startedAt: number; done: boolean; running: boolean }>();
  /** Cumulative cost per engine session (ACP agents report the running total of their session). */
  private readonly sessionCost: { amount: number; currency: string }[] = [];
  private deltaCost = { amount: 0, currency: 'USD', any: false };
  private readonly engineSessionIds: string[] = [];
  /** Monotonic: the wall clock of a container jumps (Docker on Windows), which gave negative durations. */
  private startedAt = performance.now();
  private openTools = 0;
  private toolsSince = 0;
  private turnToolMs = 0;
  private firstOutput = false;
  private sawTokens = false;

  constructor(
    readonly candidate: CandidateRecord,
    private readonly onChange: () => void,
  ) {
    this.log = new EventLog(candidate.comparisonId, candidate.id);
  }

  begin(): void {
    this.startedAt = performance.now();
    this.candidate.startedAt = Date.now();
  }

  phase(name: string, detail?: Record<string, unknown>): void {
    this.log.write('phase', { name, ...detail });
  }

  turn(): void {
    this.candidate.metrics.turns++;
    this.log.write('turn', { n: this.candidate.metrics.turns });
    this.onChange();
  }

  /** Runs one step of the candidate and records what it took: wall time, time in tools, tokens and cost. */
  async step<T>(name: string, work: () => Promise<T>): Promise<T> {
    const m = this.candidate.metrics;
    const before = { total: m.tokens.total, usd: m.cost.usd ?? 0, tools: m.toolCalls.total };
    const start = performance.now();
    this.turnToolMs = 0;
    this.phase(name);
    try {
      return await work();
    } finally {
      this.closeTools();
      this.refresh();
      const ms = Math.round(performance.now() - start);
      const toolMs = Math.min(ms, Math.round(this.turnToolMs));
      (m.phases ??= []).push({
        name,
        ms,
        toolMs,
        tokens: m.tokens.total - before.total,
        usd: Math.max(0, (m.cost.usd ?? 0) - before.usd),
        toolCalls: m.toolCalls.total - before.tools,
      });
      m.modelMs = (m.modelMs ?? 0) + ms - toolMs;
      m.toolMs = (m.toolMs ?? 0) + toolMs;
      this.onChange();
    }
  }

  /**
   * Agents announce a tool while the model still writes its input (a whole file, say). It runs once the model's message is
   * complete: the agent reports usage, asks for permission or says it is in progress. Until then the time is the model's.
   */
  private toolsStarted(): void {
    const now = performance.now();
    for (const t of this.tools.values()) {
      if (!t.done && !t.running) {
        t.running = true;
        t.startedAt = now;
        if (this.openTools++ === 0) {
          this.toolsSince = now;
        }
      }
    }
  }

  private closeTools(): void {
    if (this.openTools > 0) {
      this.turnToolMs += performance.now() - this.toolsSince;
      this.openTools = 0;
    }
    for (const t of this.tools.values()) {
      t.done = true;
    }
  }

  question(text: string): void {
    this.candidate.metrics.questions++;
    this.log.write('question', { text: text.slice(0, LOG_LINE) });
    this.onChange();
  }

  /** A fresh tap for each engine session the candidate opens (coder, retry...). */
  tap(): SessionTap {
    const slot = { amount: 0, currency: 'USD' };
    this.sessionCost.push(slot);
    return {
      onEvent: (e) => this.event(e),
      onPermission: (call, allowed) => this.permission(call, allowed),
      onLog: (line) => this.log.write('engine', { line: line.slice(0, LOG_LINE) }),
      onUsage: (u) => this.usage(u, slot),
      onStarted: (s) => this.started(s),
    };
  }

  private started(session: EngineSession): void {
    this.candidate.actualModel ??= session.model;
    if (session.sessionId) {
      this.engineSessionIds.push(session.sessionId);
    }
    this.log.write('session', {
      model: session.model,
      effort: session.effort,
      sessionId: session.sessionId,
      afterMs: Math.round(performance.now() - this.startedAt),
    });
    this.onChange();
  }

  private event(e: SessionEvent): void {
    const m = this.candidate.metrics;
    if (!this.firstOutput) {
      this.firstOutput = true;
      m.firstOutputMs = Math.round(performance.now() - this.startedAt);
      this.log.write('first-output', { afterMs: m.firstOutputMs, kind: e.kind });
    }
    if (e.kind !== 'tool') {
      return;
    }
    const known = this.tools.get(e.id);
    if (!known) {
      const kind = e.toolKind ?? 'other';
      this.tools.set(e.id, { startedAt: performance.now(), done: false, running: false });
      m.toolCalls.total++;
      m.toolCalls.byKind[kind] = (m.toolCalls.byKind[kind] ?? 0) + 1;
      this.log.write('tool', { id: e.id, title: e.title?.slice(0, 200), kind, status: e.status });
      this.onChange();
    }
    const tool = this.tools.get(e.id)!;
    if (e.status === 'in_progress') {
      this.toolsStarted();
    }
    if (!tool.done && (e.status === 'completed' || e.status === 'failed')) {
      tool.done = true;
      if (tool.running && --this.openTools === 0) {
        this.turnToolMs += performance.now() - this.toolsSince;
      }
      if (e.status === 'failed') {
        m.toolCalls.failed++;
      }
      this.log.write('tool', { id: e.id, status: e.status, ms: Math.round(performance.now() - tool.startedAt) });
      this.onChange();
    }
  }

  private permission(call: PermissionCall, allowed: boolean): void {
    this.toolsStarted();
    if (!allowed) {
      this.candidate.metrics.permissionsDenied++;
    }
    this.log.write('permission', { title: call.title?.slice(0, 200), kind: call.kind, allowed });
    this.onChange();
  }

  private usage(u: UsageReport, slot: { amount: number; currency: string }): void {
    this.toolsStarted();
    const m = this.candidate.metrics;
    const t = m.tokens;
    t.input += u.inputTokens ?? 0;
    t.output += u.outputTokens ?? 0;
    t.cacheRead += u.cacheReadTokens ?? 0;
    t.cacheWrite += u.cacheWriteTokens ?? 0;
    t.reasoning += u.reasoningTokens ?? 0;
    if (u.inputTokens !== undefined || u.outputTokens !== undefined) {
      this.sawTokens = true;
    }
    if (u.cost) {
      slot.amount = u.cost.amount;
      slot.currency = u.cost.currency;
    }
    if (u.costDelta) {
      this.deltaCost.amount += u.costDelta.amount;
      this.deltaCost.currency = u.costDelta.currency;
      this.deltaCost.any = true;
    }
    if (u.contextUsed !== undefined) {
      m.contextUsed = u.contextUsed;
      m.contextSize = u.contextSize;
    }
    this.candidate.actualModel ??= u.model;
    this.refresh();
    // The raw reading, as the engine gave it: what the report's numbers can be traced back to.
    this.log.write('usage', { ...u });
    this.onChange();
  }

  /** Recomputes the totals and the cost from everything seen so far. */
  refresh(): void {
    const m = this.candidate.metrics;
    m.tokens.total = totalTokens(m.tokens);
    m.durationMs = Math.round(performance.now() - this.startedAt);
    const reported = this.sessionCost.filter((s) => s.amount > 0);
    if (reported.length || this.deltaCost.any) {
      const currency = reported[0]?.currency ?? this.deltaCost.currency;
      const amount = reported.filter((s) => s.currency === currency).reduce((s, c) => s + c.amount, 0) + this.deltaCost.amount;
      m.cost = currency === 'USD' ? { source: 'reported', usd: amount, amount, currency } : { source: 'reported', amount, currency };
    } else if (m.cost.source !== 'copilot-credits') {
      m.cost = estimateCost(m.tokens, this.candidate.spec.price);
    }
  }

  /**
   * The Copilot CLI keeps its own usage records, with the AI credits it charged; they stand in when the agent reported no tokens
   * through the protocol (and add the credits, which only they know).
   */
  async applyEngineRecords(): Promise<void> {
    if (this.candidate.spec.engine === 'claude') {
      await this.crossCheckClaude();
    }
    if (this.candidate.spec.engine !== 'copilot') {
      return;
    }
    for (const id of this.engineSessionIds) {
      const u = await copilotSessionUsage(id).catch(() => undefined);
      if (!u) {
        continue;
      }
      const m = this.candidate.metrics;
      this.log.write('copilot-records', { sessionId: id, ...u });
      if (!this.sawTokens) {
        m.tokens.input += u.inputTokens;
        m.tokens.output += u.outputTokens;
        m.tokens.cacheRead += u.cacheReadTokens;
        m.tokens.cacheWrite += u.cacheWriteTokens;
        m.tokens.reasoning += u.reasoningTokens;
      }
      const before = m.cost.source === 'copilot-credits' ? m.cost : { credits: 0, usd: 0 };
      m.cost = { source: 'copilot-credits', credits: (before.credits ?? 0) + u.aiCredits, usd: (before.usd ?? 0) + u.costUsd };
      this.candidate.actualModel ??= u.models[0];
    }
    this.refresh();
  }

  /** Claude Code's own session log has the exact model behind an alias ("opus") and the tokens of every answer. */
  private async crossCheckClaude(): Promise<void> {
    const models = new Set<string>();
    let total = 0;
    for (const id of this.engineSessionIds) {
      const u = await claudeSessionUsage(id).catch(() => undefined);
      total += u?.total ?? 0;
      u?.models.forEach((x) => models.add(x));
    }
    if (!total) {
      return;
    }
    const m = this.candidate.metrics;
    this.candidate.actualModel = [...models].join(', ');
    m.usageVerified = Math.abs(total - m.tokens.total) / total < 0.02;
    this.log.write('claude-records', { models: [...models], total, reported: m.tokens.total, verified: m.usageVerified });
  }

  finish(): void {
    this.refresh();
    this.log.write('finish', { metrics: { ...this.candidate.metrics, diff: undefined } });
  }
}
