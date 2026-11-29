import { Cron } from 'croner';
import { all, one, run as dbRun } from '../db.js';
import { bus } from '../events.js';
import { upstream } from '../mcp/upstream.js';
import type { McpServerConfig, McpStatus } from '../mcp/types.js';
import { runs } from '../runs/manager.js';
import type { Run } from '../runs/run.js';
import { type RepoConfig, defaults, settings } from '../settings.js';
import { errorMessage, newId } from '../util.js';
import { datadogAppUrl, enrichFindings } from './datadog.js';
import { DEFAULT_MONITORING_INSTRUCTIONS, type MonitoringPromptInput, monitoringPrompt, validateInstructions } from './prompt.js';
import { reportSchema } from './schema.js';
import type { DependabotPr, Finding, MonitoringReport, ReportMeta } from './types.js';
import { monitoringWindow, normalizeEnv } from './window.js';

export type Schedule = { type: 'daily'; time: string; weekdays: number[] } | { type: 'interval'; hours: number } | { type: 'manual' };

export interface MonitoringConfig {
  services: string[];
  envs: string[];
  schedule: Schedule;
  timezone: string;
  /** Local hour the daily window starts and ends at (default 6). */
  windowStartHour: number;
  timeoutMinutes: number;
  githubOrgs: string[];
  enabled: boolean;
  checkDependabot: boolean;
  checkSnyk: boolean;
  /** Snyk project targets read like the Snyk "Issues detail" report; empty means the targets named after each service repository. */
  snykTargets: string[];
  /** Snyk report the team checks daily, linked from the monitoring report. */
  snykReportUrl: string;
  /** Service name to "owner/repo" (comma-separated for several); empty means the agent finds it. */
  serviceRepos: Record<string, string>;
}

export interface CatalogService {
  name: string;
  envs: { env: string; count: number }[];
}

export interface Catalog {
  services: CatalogService[];
  envs: { env: string; services: number }[];
  fetchedAt: number;
}

export type ReportStatus = 'checking' | 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';

export interface PreflightIssue {
  server: string;
  state: string;
  error?: string;
  /** What the user should do: sign in somewhere or retry. */
  action: 'github-signin' | 'azure-signin' | 'windows-signin' | 'oauth' | 'reconnect' | 'configure';
  blocking: boolean;
  /** Skipped with a warning; never makes the run wait. */
  optional?: boolean;
}

interface Row {
  id: string;
  created_at: number;
  updated_at: number;
  status: ReportStatus;
  trigger: string;
  window_from: string;
  window_to: string;
  config: string;
  run_id: string | null;
  report: string | null;
  issues: string | null;
  error: string | null;
}

export interface ReportRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: ReportStatus;
  trigger: string;
  windowFrom: string;
  windowTo: string;
  config: MonitoringConfig;
  runId?: string;
  report?: MonitoringReport;
  issues: PreflightIssue[];
  error?: string;
}

export type ReportSummary = Omit<ReportRecord, 'report'> & {
  overallStatus?: string;
  findingCount?: number;
  highCount?: number;
  readyPrs?: number;
  criticalVulns?: number;
  highVulns?: number;
};

/** Snyk project targets of the daily report; empty = per monitored repository. */
export const DEFAULT_SNYK_TARGETS: string[] = [];

export const DEFAULT_SNYK_REPORT_URL = '';

export function defaultConfig(): MonitoringConfig {
  return {
    services: [],
    envs: [],
    schedule: { type: 'daily', time: '06:30', weekdays: [1, 2, 3, 4, 5] },
    timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    windowStartHour: 6,
    timeoutMinutes: 120,
    githubOrgs: ['acme'],
    enabled: true,
    checkDependabot: true,
    checkSnyk: true,
    snykTargets: [...DEFAULT_SNYK_TARGETS],
    snykReportUrl: DEFAULT_SNYK_REPORT_URL,
    serviceRepos: {},
  };
}

const EMPTY_SECTIONS = { repositories: [], dependabot: [], vulnerabilities: [] };

const semverJump = (from: string, to: string): DependabotPr['updateType'] => {
  const [a, b] = [from, to].map((v) => v.replace(/^v/, '').split('.').map(Number));
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) {
    return 'unknown';
  }
  return a[0] !== b[0] ? 'major' : a[1] !== b[1] ? 'minor' : 'patch';
};

/** Fills package, versions and update type from Dependabot titles ("Bump X from 1.2.3 to 1.4.0", "Bump X and 3 others"). */
export function enrichDependabot(prs: DependabotPr[]): DependabotPr[] {
  return prs.map((p) => {
    const single = /\bbump (\S+) from (\S+) to (\S+)/i.exec(p.title);
    const group = /\bbump (\S+) and (\d+) others?\b/i.exec(p.title);
    const out = { ...p };
    if (single) {
      out.package ||= single[1];
      out.fromVersion ||= single[2];
      out.toVersion ||= single[3];
    } else if (group) {
      out.package ||= `${group[1]} +${group[2]}`;
    }
    if (out.updateType === 'unknown' && out.fromVersion && out.toVersion) {
      out.updateType = semverJump(out.fromVersion, out.toVersion);
    }
    return out;
  });
}

function toRecord(r: Row): ReportRecord {
  // Reports saved before the dependency sections existed lack them.
  const report = r.report ? { ...EMPTY_SECTIONS, ...(JSON.parse(r.report) as MonitoringReport) } : undefined;
  const app = datadogAppUrl(serversWhere(isDatadog)[0]?.url);
  return {
    id: r.id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    status: r.status,
    trigger: r.trigger,
    windowFrom: r.window_from,
    windowTo: r.window_to,
    config: { ...defaultConfig(), ...(JSON.parse(r.config) as Partial<MonitoringConfig>) },
    runId: r.run_id ?? undefined,
    report: report && {
      ...report,
      dependabot: enrichDependabot(report.dependabot),
      findings: enrichFindings(report.findings, app, r.window_from, r.window_to),
    },
    issues: r.issues ? (JSON.parse(r.issues) as PreflightIssue[]) : [],
    error: r.error ?? undefined,
  };
}

export function reportMeta(r: ReportRecord): ReportMeta {
  return {
    id: r.id,
    createdAt: r.createdAt,
    windowFrom: r.windowFrom,
    windowTo: r.windowTo,
    timezone: r.config.timezone,
    services: r.config.services,
    envs: r.config.envs,
  };
}

/** Parses the TSV block analyze_datadog_logs returns. */
export function parseTsv(text: string): Record<string, string>[] {
  const body = /<TSV_DATA>\s*([\s\S]*?)\s*<\/TSV_DATA>/.exec(text)?.[1] ?? text;
  const lines = body.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) {
    return [];
  }
  const header = lines[0].split('\t').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split('\t');
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

export function buildCatalog(rows: Record<string, string>[]): Catalog {
  const services = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const name = r.service;
    if (!name) {
      continue;
    }
    const env = r.env || '(none)';
    const envs = services.get(name) ?? new Map<string, number>();
    envs.set(env, (envs.get(env) ?? 0) + Math.round(Number(r.c ?? r.count ?? 0)));
    services.set(name, envs);
  }
  const list = [...services.entries()]
    .map(([name, envs]) => ({ name, envs: [...envs.entries()].map(([env, count]) => ({ env, count })).sort((a, b) => b.count - a.count) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const envCounts = new Map<string, number>();
  for (const s of list) {
    for (const e of s.envs) {
      envCounts.set(e.env, (envCounts.get(e.env) ?? 0) + 1);
    }
  }
  return {
    services: list,
    envs: [...envCounts.entries()].map(([env, n]) => ({ env, services: n })).sort((a, b) => b.services - a.services),
    fetchedAt: Date.now(),
  };
}

const isDatadog = (c: McpServerConfig): boolean => c.catalogId === 'datadog' || /datadoghq/i.test(c.url ?? '');
const isGithub = (c: McpServerConfig): boolean => c.catalogId === 'github' || /api\.githubcopilot\.com|api\.github\.com/i.test(c.url ?? '');
const isDatabase = (c: McpServerConfig): boolean => c.catalogId === 'postgres' || c.catalogId === 'mssql';
const isSnyk = (c: McpServerConfig): boolean => c.catalogId === 'snyk';

function serversWhere(pred: (c: McpServerConfig) => boolean): McpServerConfig[] {
  return upstream
    .names()
    .map((n) => upstream.config(n)!)
    .filter((c) => c?.enabled && pred(c));
}

function actionFor(cfg: McpServerConfig, status: McpStatus | undefined): PreflightIssue['action'] {
  const error = status?.error ?? '';
  if (cfg.catalogId === 'mssql' && /Settings > Accounts|Sign-ins page|Login failed|untrusted domain/i.test(error)) {
    return 'windows-signin';
  }
  if (cfg.useGithubAuth || /GitHub/.test(error)) {
    return 'github-signin';
  }
  if (status?.state === 'needs-auth' && cfg.transport !== 'stdio') {
    return 'oauth';
  }
  if (cfg.catalogId === 'postgres' && /token|credential|az login|AADSTS/i.test(error)) {
    return 'azure-signin';
  }
  return 'reconnect';
}

/** Daily monitoring: configuration, Datadog catalog, pre-flight checks, runs, reports and schedule. */
/** Validates a monitoring configuration on top of `base`; throws with a message for the user. */
export function normalizeMonitoringConfig(input: Partial<MonitoringConfig>, base: MonitoringConfig = defaultConfig()): MonitoringConfig {
  const next: MonitoringConfig = { ...base, ...input };
  if (!next.services?.length || !next.envs?.length) {
    throw new Error('Select at least one service and one environment.');
  }
  if (next.schedule.type === 'daily') {
    if (!/^\d{1,2}:\d{2}$/.test(next.schedule.time)) {
      throw new Error('Time must be HH:MM.');
    }
    if (!next.schedule.weekdays.length) {
      throw new Error('Pick at least one weekday.');
    }
  }
  if (next.schedule.type === 'interval' && !(next.schedule.hours >= 1)) {
    throw new Error('Interval must be at least 1 hour.');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: next.timezone });
  } catch {
    throw new Error(`Unknown time zone ${next.timezone}`);
  }
  next.windowStartHour = Math.max(0, Math.min(23, Math.trunc(next.windowStartHour)));
  next.timeoutMinutes = Math.max(10, Math.min(600, Math.trunc(next.timeoutMinutes)));
  const repos: Record<string, string> = {};
  for (const [service, value] of Object.entries(next.serviceRepos ?? {})) {
    const list = String(value)
      .split(',')
      .map((r) =>
        r
          .trim()
          .replace(/^https:\/\/github\.com\//i, '')
          .replace(/\.git$/, ''),
      )
      .filter(Boolean);
    const bad = list.find((r) => !/^[\w.-]+\/[\w.-]+$/.test(r));
    if (bad) {
      throw new Error(`Repository "${bad}" for ${service} must be owner/repo.`);
    }
    if (list.length) {
      repos[service] = list.join(', ');
    }
  }
  next.serviceRepos = repos;
  next.snykTargets = [...new Set((next.snykTargets ?? []).map((t) => String(t).trim()).filter(Boolean))];
  next.snykReportUrl = String(next.snykReportUrl ?? '').trim();
  if (next.snykReportUrl && !/^https:\/\//i.test(next.snykReportUrl)) {
    throw new Error('The Snyk report link must start with https://.');
  }

  return next;
}

const dailyCron = (s: { time: string; weekdays: number[] }): string => {
  const [h, m] = s.time.split(':').map(Number);

  return `${m} ${h} * * ${s.weekdays.join(',')}`;
};

/** The latest slot of `expr` in the last 24 hours that no report started after, if any. */
export function missedSlot(expr: string, timezone: string, now: Date, lastReportAt: number | undefined): Date | undefined {
  const cron = new Cron(expr, { timezone, paused: true });
  let slot: Date | undefined;
  for (let next = cron.nextRun(new Date(now.getTime() - 24 * 3600_000)); next && next <= now; next = cron.nextRun(next)) {
    slot = next;
  }
  cron.stop();

  return slot && (lastReportAt === undefined || lastReportAt < slot.getTime()) ? slot : undefined;
}

export class MonitoringService {
  private job?: Cron | ReturnType<typeof setInterval>;
  private catchUp?: ReturnType<typeof setTimeout>;

  config(): MonitoringConfig | undefined {
    const c = settings.get<MonitoringConfig | null>('monitoring.config', null);
    return c ? { ...defaultConfig(), ...c } : undefined;
  }

  saveConfig(input: Partial<MonitoringConfig>): MonitoringConfig {
    const next = normalizeMonitoringConfig(input, this.config() ?? defaultConfig());
    settings.set('monitoring.config', next);
    this.schedule();
    bus.publish('monitoring', { config: true });
    return next;
  }

  /** Instructions given to the monitoring agent: the user's edited copy, or the built-in ones. */
  instructions(): { template: string; custom: boolean } {
    const custom = settings.get<string | null>('monitoring.instructions', null);

    return { template: custom ?? DEFAULT_MONITORING_INSTRUCTIONS, custom: custom !== null };
  }

  /** Saves edited instructions; an empty or built-in text goes back to the built-in ones. */
  saveInstructions(template: string | undefined): { template: string; custom: boolean } {
    const text = (template ?? '').replace(/\r\n/g, '\n');
    if (!text.trim() || text.trim() === DEFAULT_MONITORING_INSTRUCTIONS.trim()) {
      settings.set('monitoring.instructions', undefined);
    } else {
      validateInstructions(text);
      settings.set('monitoring.instructions', text);
    }
    bus.publish('monitoring', { config: true });

    return this.instructions();
  }

  /** Renders instructions for the current configuration and window, assuming every MCP server is up. */
  previewInstructions(template: string): string {
    const config = this.config() ?? defaultConfig();
    const window = monitoringWindow(new Date(), config.windowStartHour, config.timezone);
    validateInstructions(template);

    return monitoringPrompt(this.promptInput(config, window.from, window.to, new Set()), template);
  }

  private promptInput(config: MonitoringConfig, from: Date, to: Date, down: Set<string>): MonitoringPromptInput {
    const { datadog, github, snyk, databases } = this.serversFor(config);
    const useGithub = github && !down.has(github.name) ? github : undefined;
    const useSnyk = snyk && !down.has(snyk.name) ? snyk : undefined;

    return {
      from,
      to,
      timezone: config.timezone,
      services: config.services,
      envs: config.envs,
      datadogServer: datadog?.name ?? 'datadog',
      githubServer: useGithub?.name,
      databases: databases
        .filter((d) => !down.has(d.name))
        .map((d) => ({ name: d.name, envTag: d.envTag, kind: d.catalogId === 'mssql' ? 'SQL Server' : 'PostgreSQL', title: d.title })),
      githubOrgs: config.githubOrgs,
      serviceRepos: config.serviceRepos,
      checkDependabot: config.checkDependabot,
      snykServer: useSnyk?.name,
      checkSnyk: config.checkSnyk,
      snykTargets: config.snykTargets,
      snykReportUrl: config.snykReportUrl,
    };
  }

  datadogServer(): string | undefined {
    return serversWhere(isDatadog)[0]?.name;
  }

  catalog(): Catalog | undefined {
    return settings.get<Catalog | null>('monitoring.catalog', null) ?? undefined;
  }

  /** Lists every service and environment that logged in Datadog recently. */
  async refreshCatalog(): Promise<Catalog> {
    const server = this.datadogServer();
    if (!server) {
      throw new Error('No Datadog MCP server is configured. Add it on the MCP Servers page.');
    }
    await this.waitForStartup(60_000);
    let lastError = '';
    for (const from of ['now-7d', 'now-2d']) {
      const result = await upstream.callTool(
        server,
        'analyze_datadog_logs',
        {
          sql_query: 'SELECT service, env, count(*) AS c FROM logs GROUP BY service, env ORDER BY c DESC LIMIT 5000',
          filter: '*',
          from,
          to: 'now',
          max_tokens: 100000,
          telemetry: { intent: 'List services and environments so the user can pick what the daily monitoring covers' },
        },
        'monitoring',
      );
      const text = (result.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      if (!result.isError) {
        const catalog = buildCatalog(parseTsv(text));
        if (catalog.services.length) {
          settings.set('monitoring.catalog', catalog);
          return catalog;
        }
        lastError = 'Datadog returned no services';
      } else {
        lastError = text;
      }
    }
    throw new Error(`Could not load services from Datadog: ${lastError.slice(0, 500)}`);
  }

  /** Waits until no MCP server is still starting. */
  async waitForStartup(maxMs = 180_000): Promise<void> {
    const until = Date.now() + maxMs;
    while (Date.now() < until && upstream.statusList().some((s) => s.enabled && s.state === 'connecting')) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  serversFor(config: MonitoringConfig): { datadog?: McpServerConfig; github?: McpServerConfig; snyk?: McpServerConfig; databases: McpServerConfig[] } {
    const envs = new Set(config.envs.map(normalizeEnv));
    return {
      datadog: serversWhere(isDatadog)[0],
      github: serversWhere(isGithub)[0],
      snyk: config.checkSnyk ? serversWhere(isSnyk)[0] : undefined,
      databases: serversWhere((c) => isDatabase(c) && (c.envTag === 'none' || envs.has(c.envTag))),
    };
  }

  /** Every MCP server the monitoring needs must be up; returns what the user has to fix. */
  async preflight(config: MonitoringConfig): Promise<PreflightIssue[]> {
    await this.waitForStartup();
    const { datadog, github, snyk, databases } = this.serversFor(config);
    const issues: PreflightIssue[] = [];
    if (!datadog) {
      return [{ server: 'datadog', state: 'missing', error: 'No Datadog MCP server configured', action: 'configure', blocking: true }];
    }
    const check = (cfg: McpServerConfig, blocking: boolean, optional = false): void => {
      const status = upstream.status(cfg.name);
      if (status?.state !== 'connected') {
        issues.push({ server: cfg.name, state: status?.state ?? 'unknown', error: status?.error, action: actionFor(cfg, status), blocking, optional });
      }
    };
    check(datadog, true);
    if (github) {
      check(github, false);
    } else {
      issues.push({
        server: 'github',
        state: 'missing',
        error: 'No GitHub MCP server: code analysis and Dependabot checks will be skipped',
        action: 'configure',
        blocking: false,
      });
    }
    if (snyk) {
      check(snyk, false, true);
    } else if (config.checkSnyk) {
      issues.push({
        server: 'snyk',
        state: 'missing',
        error: 'No "Snyk reports" MCP server (MCP servers > Add from catalog): the report has no Snyk vulnerabilities.',
        action: 'configure',
        blocking: false,
        optional: true,
      });
    }
    databases.forEach((d) => check(d, false));
    return issues;
  }

  list(limit = 100): ReportSummary[] {
    return all<Row>('SELECT * FROM monitoring_reports ORDER BY created_at DESC LIMIT ?', limit).map((r) => {
      const { report, ...rest } = toRecord(r);
      return {
        ...rest,
        overallStatus: report?.overallStatus,
        findingCount: report?.findings.length,
        highCount: report?.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
        readyPrs: report?.dependabot.filter((p) => p.ready).length,
        criticalVulns: report?.vulnerabilities.reduce((n, v) => n + v.critical, 0),
        highVulns: report?.vulnerabilities.reduce((n, v) => n + v.high, 0),
      };
    });
  }

  get(id: string): ReportRecord | undefined {
    const row = one<Row>('SELECT * FROM monitoring_reports WHERE id = ?', id);
    return row ? toRecord(row) : undefined;
  }

  private update(id: string, patch: Partial<{ status: ReportStatus; run_id: string; report: string; issues: string; error: string | null }>): void {
    const sets = Object.keys(patch).map((k) => `${k} = ?`);
    dbRun(
      `UPDATE monitoring_reports SET ${[...sets, 'updated_at = ?'].join(', ')} WHERE id = ?`,
      ...(Object.values(patch) as (string | null)[]),
      Date.now(),
      id,
    );
    bus.publish('monitoring', { id });
  }

  delete(id: string): void {
    dbRun('DELETE FROM monitoring_reports WHERE id = ?', id);
    bus.publish('monitoring', { id, deleted: true });
  }

  private active(): ReportRecord | undefined {
    const row = one<Row>("SELECT * FROM monitoring_reports WHERE status IN ('checking', 'running') ORDER BY created_at DESC LIMIT 1");
    return row ? toRecord(row) : undefined;
  }

  /** Starts a monitoring run now (manual or scheduled). A run already in progress is returned instead of starting another. */
  start(trigger: 'manual' | 'schedule', force = false): ReportRecord {
    const config = this.config();
    if (!config) {
      throw new Error('Configure the monitoring first.');
    }
    const active = this.active();
    if (active) {
      return active;
    }
    // A run waiting for the user is replaced by the new request.
    dbRun("UPDATE monitoring_reports SET status = 'cancelled', updated_at = ? WHERE status = 'waiting'", Date.now());
    const window = monitoringWindow(new Date(), config.windowStartHour, config.timezone);
    const id = newId();
    dbRun(
      'INSERT INTO monitoring_reports(id, created_at, updated_at, status, trigger, window_from, window_to, config) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      Date.now(),
      Date.now(),
      'checking',
      trigger,
      window.from.toISOString(),
      window.to.toISOString(),
      JSON.stringify(config),
    );
    bus.publish('monitoring', { id });
    void this.checkAndLaunch(id, force);
    return this.get(id)!;
  }

  /** Re-checks the MCP servers of a waiting run and starts it; `force` accepts non-blocking problems. */
  continue(id: string, force: boolean): ReportRecord {
    const rec = this.get(id);
    if (!rec || rec.status !== 'waiting') {
      throw new Error('This monitoring run is not waiting for you.');
    }
    this.update(id, { status: 'checking' });
    void this.checkAndLaunch(id, force);
    return this.get(id)!;
  }

  async cancel(id: string): Promise<void> {
    const rec = this.get(id);
    if (!rec) {
      return;
    }
    if (rec.runId) {
      await runs.stop(rec.runId);
    }
    if (['checking', 'waiting', 'running'].includes(rec.status)) {
      this.update(id, { status: 'cancelled' });
    }
  }

  private async checkAndLaunch(id: string, force: boolean): Promise<void> {
    const rec = this.get(id)!;
    try {
      const issues = await this.preflight(rec.config);
      const blocking = issues.some((i) => i.blocking);
      const needsUser = issues.some((i) => !i.optional);
      if (blocking || (needsUser && !force)) {
        this.update(id, { status: 'waiting', issues: JSON.stringify(issues), error: blocking ? 'Datadog is required' : null });
        return;
      }
      this.launch(rec, issues);
    } catch (e) {
      this.update(id, { status: 'failed', error: errorMessage(e) });
    }
  }

  private launch(rec: ReportRecord, issues: PreflightIssue[]): void {
    const { datadog, github, snyk, databases } = this.serversFor(rec.config);
    const down = new Set(issues.map((i) => i.server));
    const dbs = databases.filter((d) => !down.has(d.name));
    const useGithub = github && !down.has(github.name) ? github : undefined;
    const useSnyk = snyk && !down.has(snyk.name) ? snyk : undefined;
    const prompt = monitoringPrompt(this.promptInput(rec.config, new Date(rec.windowFrom), new Date(rec.windowTo), down), this.instructions().template);
    const run = runs.startMonitoring(
      {
        reportId: rec.id,
        title: `Monitoring ${rec.windowFrom.slice(0, 10)} to ${rec.windowTo.slice(0, 10)}`,
        prompt,
        servers: [datadog!.name, ...(useGithub ? [useGithub.name] : []), ...(useSnyk ? [useSnyk.name] : []), ...dbs.map((d) => d.name)],
        timeoutMinutes: rec.config.timeoutMinutes,
      },
      async (finished) => this.complete(rec.id, finished),
    );
    this.update(rec.id, { status: 'running', run_id: run.id, issues: JSON.stringify(issues), error: null });
  }

  private async complete(id: string, run: Run): Promise<void> {
    if (run.status === 'stopped') {
      this.update(id, { status: 'cancelled', error: 'Stopped' });
      return;
    }
    const parsed = reportSchema.safeParse(run.report);
    if (parsed.success) {
      this.update(id, { status: 'done', report: JSON.stringify({ ...parsed.data, dependabot: enrichDependabot(parsed.data.dependabot) }), error: null });
      return;
    }
    const lastAnswer = [...run.transcript].reverse().find((m) => m.role === 'agent')?.text;
    this.update(id, {
      status: 'failed',
      error: run.report
        ? `The report did not match the expected format: ${parsed.error.message.slice(0, 300)}`
        : (run.meta.error ?? 'The agent ended without submitting a report.'),
      report: lastAnswer
        ? JSON.stringify({
            overallStatus: 'degraded',
            summary: lastAnswer,
            services: [],
            findings: [],
            performance: [],
            incidents: [],
            recommendations: [],
            ...EMPTY_SECTIONS,
          })
        : '',
    });
  }

  /** Resolves the repository of a code fix to a configured repo (adding github.com repos on the fly). */
  resolveRepo(finding: Finding, explicit?: string): RepoConfig {
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos);
    if (explicit) {
      const found = repos.find((r) => r.name === explicit);
      if (!found) {
        throw new Error(`Repository ${explicit} is not configured`);
      }
      return found;
    }
    const wanted = (finding.codeFix?.repository ?? '').trim();
    if (!wanted) {
      throw new Error('This finding has no repository; pick one.');
    }
    const short = wanted
      .replace(/\.git$/, '')
      .split('/')
      .pop()!
      .toLowerCase();
    const match = repos.find(
      (r) =>
        r.name.toLowerCase() === short ||
        r.url
          .toLowerCase()
          .replace(/\.git$/, '')
          .endsWith(`/${short}`),
    );
    if (match) {
      return match;
    }
    const url = /^https:\/\//i.test(wanted) ? wanted : /^[\w.-]+\/[\w.-]+$/.test(wanted) ? `https://github.com/${wanted.replace(/\.git$/, '')}.git` : '';
    if (!url) {
      throw new Error(`Cannot resolve repository "${wanted}"; add it in Settings.`);
    }
    const repo = { name: short, url };
    settings.set('repos', [...repos, repo]);
    return repo;
  }

  async delegateFix(reportId: string, findingId: string, repoName?: string): Promise<Run> {
    const rec = this.get(reportId);
    const finding = rec?.report?.findings.find((f) => f.id === findingId);
    if (!rec?.report || !finding) {
      throw new Error('Finding not found');
    }
    const repo = this.resolveRepo(finding, repoName);
    const run = await runs.startFix({ reportId, finding, repo }, async () => undefined);
    finding.fixRunId = run.id;
    this.update(reportId, { report: JSON.stringify(rec.report) });
    return run;
  }

  nextRunAt(): number | undefined {
    if (this.job instanceof Cron) {
      return this.job.nextRun()?.getTime();
    }
    const c = this.config();
    if (this.job && c?.schedule.type === 'interval') {
      const last = one<{ t: number }>("SELECT max(created_at) AS t FROM monitoring_reports WHERE trigger = 'schedule'")?.t ?? Date.now();
      return last + c.schedule.hours * 3600_000;
    }
    return undefined;
  }

  schedule(): void {
    if (this.job instanceof Cron) {
      this.job.stop();
    } else if (this.job) {
      clearInterval(this.job);
    }
    this.job = undefined;
    const c = this.config();
    if (!c?.enabled) {
      return;
    }
    const fire = (): void => {
      try {
        this.start('schedule');
      } catch (e) {
        console.warn(`Scheduled monitoring failed to start: ${errorMessage(e)}`);
      }
    };
    if (c.schedule.type === 'daily') {
      this.job = new Cron(dailyCron(c.schedule), { timezone: c.timezone, protect: true }, fire);
    } else if (c.schedule.type === 'interval') {
      const timer = setInterval(fire, c.schedule.hours * 3600_000);
      timer.unref();
      this.job = timer;
    }
  }

  /** Runs interrupted by an app restart cannot resume; those an older dev process still drives finish there. */
  init(): void {
    for (const row of all<{ id: string; run_id: string | null }>("SELECT id, run_id FROM monitoring_reports WHERE status IN ('checking', 'running')")) {
      if (!row.run_id || !runs.drivenElsewhere(row.run_id)) {
        dbRun("UPDATE monitoring_reports SET status = 'failed', error = 'Interrupted by an app restart' WHERE id = ?", row.id);
      }
    }
    this.schedule();
    // The host may be off or signed out at the scheduled time (e.g. nightly reboot), so run the missed slot
    // once the server is listening and the MCP servers had time to start.
    this.catchUp = setTimeout(() => this.runMissed(), 60_000);
    this.catchUp.unref();
  }

  private runMissed(): void {
    const c = this.config();
    if (!c?.enabled || c.schedule.type !== 'daily') {
      return;
    }
    const last = one<{ t: number | null }>('SELECT max(created_at) AS t FROM monitoring_reports')?.t ?? undefined;
    const slot = missedSlot(dailyCron(c.schedule), c.timezone, new Date(), last);
    if (!slot) {
      return;
    }
    console.log(`Running the monitoring missed at ${slot.toISOString()}`);
    try {
      this.start('schedule');
    } catch (e) {
      console.warn(`Missed monitoring failed to start: ${errorMessage(e)}`);
    }
  }

  shutdown(): void {
    clearTimeout(this.catchUp);
    if (this.job instanceof Cron) {
      this.job.stop();
    } else if (this.job) {
      clearInterval(this.job);
    }
  }
}

export const monitoring = new MonitoringService();
