import { Cron } from 'croner';
import { all, one, run as dbRun } from './db.js';
import { bus, notify as notifyApp } from './events.js';
import { type AutomationSpec, runs } from './runs/manager.js';
import { ACTIVE, type Run } from './runs/run.js';
import { clip, errorMessage, newId } from './util.js';

export type Trigger = { type: 'cron'; expr: string; timezone?: string } | { type: 'interval'; minutes: number } | { type: 'manual' };

export interface Automation {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: Trigger;
  prompt: string;
  agent?: string;
  servers: string[];
  writePolicy: 'deny' | 'ask' | 'allow';
  timeoutMinutes: number;
  concurrency: 'skip' | 'queue';
  webhookUrl?: string;
}

export interface AutomationView extends Automation {
  lastRunAt?: number;
  lastRunId?: string;
  lastStatus?: string;
  nextRunAt?: number;
}

export const AUTOMATION_TEMPLATES: Omit<Automation, 'id'>[] = [
  {
    name: 'Daily production error summary',
    description: 'Summarize yesterday\'s production errors from Datadog and suggest likely causes.',
    enabled: false,
    trigger: { type: 'cron', expr: '0 8 * * 1-5' },
    prompt:
      'Using the Datadog MCP server, summarize error logs with env:prd between {{yesterday}} 00:00 and {{date}} 00:00 (UTC). Group them by service and error message, give counts, the first and last occurrence, a likely cause and a suggested fix for each group. End with a ```csv table of the groups.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 30,
    concurrency: 'skip',
  },
  {
    name: 'Daily standup notes',
    description: 'What changed on the team\'s work items and pull requests since the last run.',
    enabled: false,
    trigger: { type: 'cron', expr: '30 8 * * 1-5' },
    prompt:
      'Using the Azure DevOps (ado) MCP server, list work items of the current sprint that changed since {{lastRunAt}} and pull requests created, updated or completed in the same period. Produce short standup notes grouped by person.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 20,
    concurrency: 'skip',
  },
  {
    name: 'MCP connectivity check',
    description: 'Call a cheap read-only tool on each database server and report failures.',
    enabled: false,
    trigger: { type: 'interval', minutes: 240 },
    prompt: 'For every database MCP server available, call its list_databases tool once and report which ones work and which fail, with the error message.',
    servers: [],
    writePolicy: 'deny',
    timeoutMinutes: 10,
    concurrency: 'skip',
  },
];

interface Row {
  id: string;
  config: string;
  last_run_at: number | null;
  last_run_id: string | null;
}

export function validateAutomation(input: Partial<Automation>): Automation {
  if (!input.name?.trim()) {
    throw new Error('Name is required.');
  }
  if (!input.prompt?.trim()) {
    throw new Error('Instructions are required.');
  }
  const trigger = input.trigger ?? { type: 'manual' };
  if (trigger.type === 'cron') {
    try {
      new Cron(trigger.expr, { timezone: trigger.timezone || undefined, paused: true }).stop();
    } catch (e) {
      throw new Error(`Invalid cron expression: ${errorMessage(e)}`);
    }
  }
  if (trigger.type === 'interval' && !(trigger.minutes >= 1)) {
    throw new Error('Interval must be at least 1 minute.');
  }
  return {
    id: input.id || newId(),
    name: input.name.trim(),
    description: input.description,
    enabled: input.enabled ?? true,
    trigger,
    prompt: input.prompt,
    agent: input.agent || undefined,
    servers: input.servers ?? [],
    writePolicy: input.writePolicy ?? 'deny',
    timeoutMinutes: Math.max(1, Math.min(600, input.timeoutMinutes ?? 30)),
    concurrency: input.concurrency ?? 'skip',
    webhookUrl: input.webhookUrl?.trim() || undefined,
  };
}

/** Persists automations and runs them on their cron or interval schedule. */
export class AutomationScheduler {
  private readonly jobs = new Map<string, Cron | ReturnType<typeof setInterval>>();
  private readonly queued = new Set<string>();
  private stopped = false;

  init(): void {
    for (const a of this.listRaw()) {
      this.schedule(a);
    }
  }

  private listRaw(): Automation[] {
    return all<Row>('SELECT * FROM automations').map((r) => JSON.parse(r.config) as Automation);
  }

  list(): AutomationView[] {
    return all<Row>('SELECT * FROM automations ORDER BY updated_at DESC').map((r) => this.view(r));
  }

  get(id: string): AutomationView | undefined {
    const row = one<Row>('SELECT * FROM automations WHERE id = ?', id);
    return row ? this.view(row) : undefined;
  }

  private view(r: Row): AutomationView {
    const a = JSON.parse(r.config) as Automation;
    const job = this.jobs.get(a.id);
    const lastRun = r.last_run_id ? runs.get(r.last_run_id) : undefined;
    let nextRunAt: number | undefined;
    if (job instanceof Cron) {
      nextRunAt = job.nextRun()?.getTime();
    } else if (job && a.trigger.type === 'interval') {
      nextRunAt = (r.last_run_at ?? Date.now()) + a.trigger.minutes * 60_000;
    }
    return { ...a, lastRunAt: r.last_run_at ?? undefined, lastRunId: r.last_run_id ?? undefined, lastStatus: lastRun?.status, nextRunAt };
  }

  save(input: Partial<Automation>): AutomationView {
    const a = validateAutomation(input);
    dbRun(
      'INSERT INTO automations(id, config, updated_at) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at',
      a.id,
      JSON.stringify(a),
      Date.now(),
    );
    this.schedule(a);
    bus.publish('automation', { id: a.id });
    return this.get(a.id)!;
  }

  delete(id: string): void {
    this.unschedule(id);
    dbRun('DELETE FROM automations WHERE id = ?', id);
    bus.publish('automation', { id, deleted: true });
  }

  private unschedule(id: string): void {
    const job = this.jobs.get(id);
    if (job instanceof Cron) {
      job.stop();
    } else if (job) {
      clearInterval(job);
    }
    this.jobs.delete(id);
  }

  private schedule(a: Automation): void {
    this.unschedule(a.id);
    if (!a.enabled) {
      return;
    }
    if (a.trigger.type === 'cron') {
      this.jobs.set(a.id, new Cron(a.trigger.expr, { timezone: a.trigger.timezone || undefined, protect: true }, () => void this.trigger(a.id, 'schedule')));
    } else if (a.trigger.type === 'interval') {
      const timer = setInterval(() => void this.trigger(a.id, 'schedule'), a.trigger.minutes * 60_000);
      timer.unref();
      this.jobs.set(a.id, timer);
    }
  }

  /** Starts a run now unless one is already active (skip) or queues one more (queue). */
  trigger(id: string, reason: 'schedule' | 'manual'): Run | undefined {
    const row = one<Row>('SELECT * FROM automations WHERE id = ?', id);
    if (!row) {
      throw new Error('Automation not found');
    }
    const a = JSON.parse(row.config) as Automation;
    const last = row.last_run_id ? runs.get(row.last_run_id) : undefined;
    if (last && ACTIVE.includes(last.status)) {
      if (a.concurrency === 'queue' && reason === 'schedule') {
        this.queued.add(id);
      }
      return reason === 'manual' ? last : undefined;
    }
    const spec: AutomationSpec = {
      id: a.id,
      name: a.name,
      prompt: a.prompt,
      agent: a.agent,
      servers: a.servers,
      writePolicy: a.writePolicy,
      timeoutMinutes: a.timeoutMinutes,
      webhookUrl: a.webhookUrl,
    };
    const run = runs.startAutomation(spec, row.last_run_at ?? undefined, async (finished) => {
      await this.notify(a, finished);
      if (this.queued.delete(a.id) && !this.stopped) {
        this.trigger(a.id, 'schedule');
      }
    });
    dbRun('UPDATE automations SET last_run_at = ?, last_run_id = ? WHERE id = ?', Date.now(), run.id, id);
    bus.publish('automation', { id });
    return run;
  }

  /** Posts the result to an incoming webhook (Teams, Slack or any endpoint accepting {"text": ...}). */
  private async notify(a: Automation, run: Run): Promise<void> {
    const lastAnswer = [...run.transcript].reverse().find((m) => m.role === 'agent')?.text ?? '';
    // Team chat channels that picked automations get it through the app notification.
    notifyApp({ kind: 'automation', title: `${a.name}: ${run.status}`, body: clip(run.meta.summary || lastAnswer, 3000), link: `/runs/${run.id}`, tag: `automation-${run.id}` });
    if (!a.webhookUrl || !/^https:\/\//i.test(a.webhookUrl)) {
      return;
    }
    const text = `**${a.name}**: ${run.status}${run.meta.summary ? `\n\n${run.meta.summary}` : ''}\n\n${clip(lastAnswer, 3000)}`;
    // A webhook that is down must not keep the queued next run from starting.
    try {
      const res = await fetch(a.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(30_000) });
      if (!res.ok) {
        console.warn(`[automation ${a.name}] webhook answered ${res.status}`);
      }
    } catch (e) {
      console.warn(`[automation ${a.name}] webhook failed: ${errorMessage(e)}`);
    }
  }

  shutdown(): void {
    this.stopped = true;
    for (const id of [...this.jobs.keys()]) {
      this.unschedule(id);
    }
  }
}

export const scheduler = new AutomationScheduler();
