import {
  ActivityIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  ClipboardCheckIcon,
  CodeIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  InfoIcon,
  PencilIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ScrollTextIcon,
  SearchIcon,
  ServerIcon,
  ShieldAlertIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { EmptyState, Field, PageHeader } from '@/components/layout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { del, download, get, getText, post, put, timeAgo, useEvents, useLoad } from '../api';
import { GithubOrgSelect, type GithubRepoOption, GithubRepoSelect } from '../components/GithubSelect';
import { Markdown } from '../components/Markdown';
import { RunPanel, StatusBadge } from '../components/RunPanel';
import { browserTimeZone, TimeZoneInput } from '../components/TimeZoneInput';
import type { McpStatus, SettingsView } from '../types';
import { type SecurityReport, SecuritySection } from './monitoring/Security';

export type Schedule = { type: 'daily'; time: string; weekdays: number[] } | { type: 'interval'; hours: number } | { type: 'manual' };

export interface MonitoringConfig {
  services: string[];
  envs: string[];
  schedule: Schedule;
  timezone: string;
  windowStartHour: number;
  timeoutMinutes: number;
  githubOrgs: string[];
  enabled: boolean;
  checkDependabot?: boolean;
  checkSnyk?: boolean;
  snykTargets?: string[];
  snykReportUrl?: string;
  serviceRepos?: Record<string, string>;
}

export interface Catalog {
  services: { name: string; envs: { env: string; count: number }[] }[];
  envs: { env: string; services: number }[];
  fetchedAt: number;
}

export interface Issue {
  server: string;
  state: string;
  error?: string;
  action: 'github-signin' | 'azure-signin' | 'windows-signin' | 'oauth' | 'reconnect' | 'configure';
  blocking: boolean;
  optional?: boolean;
}

export interface LogEntry {
  timestamp?: string;
  service?: string;
  env?: string;
  status?: string;
  message: string;
  correlationId?: string;
  traceId?: string;
  url?: string;
  correlationUrl?: string;
}

export interface Finding {
  id: string;
  title: string;
  service: string;
  env: string;
  severity: string;
  category: string;
  occurrences?: number;
  firstSeen?: string;
  lastSeen?: string;
  description: string;
  evidence: string[];
  logs?: LogEntry[];
  rootCause?: string;
  dataAnalysis?: string;
  fixType: string;
  proposedFix?: string;
  dataFixScript?: { server?: string; database?: string; script: string; rollback?: string; notes?: string };
  codeFix?: { repository: string; files: string[]; description: string; patch?: string };
  links: string[];
  fixRunId?: string;
}

export interface Report extends SecurityReport {
  overallStatus: string;
  summary: string;
  services: { service: string; env: string; status: string; errorCount?: number; errorChange?: string; p95LatencyMs?: number; latencyChange?: string; notes?: string }[];
  findings: Finding[];
  performance: { service: string; env: string; metric: string; current: string; baseline: string; change: string; host?: string; notes?: string }[];
  incidents: { id: string; title: string; severity?: string; status?: string; url?: string }[];
  recommendations: string[];
}

export interface ReportRecord {
  id: string;
  createdAt: number;
  status: string;
  trigger: string;
  windowFrom: string;
  windowTo: string;
  config: MonitoringConfig;
  runId?: string;
  report?: Report;
  issues: Issue[];
  error?: string;
  overallStatus?: string;
  findingCount?: number;
  highCount?: number;
  readyPrs?: number;
  criticalVulns?: number;
  highVulns?: number;
}

export interface Overview {
  config: MonitoringConfig | null;
  defaults?: Pick<MonitoringConfig, 'snykTargets' | 'snykReportUrl'>;
  datadogServer: string | null;
  nextRunAt: number | null;
  latest: ReportRecord | null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

function fmt(iso: string, tz: string): string {
  return new Date(iso).toLocaleString(undefined, { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function describeSchedule(s: Schedule): string {
  if (s.type === 'daily') {
    return `${s.weekdays.map((d) => WEEKDAYS[d]).join(', ')} at ${s.time}`;
  }
  return s.type === 'interval' ? `every ${s.hours} h` : 'manual only';
}

const STATUS_VARIANTS: Record<string, BadgeVariant> = {
  critical: 'destructive',
  high: 'destructive',
  incident: 'destructive',
  error: 'destructive',
  medium: 'warning',
  degraded: 'warning',
  warning: 'warning',
  low: 'info',
  info: 'secondary',
  healthy: 'success',
  ok: 'success',
};

const SEVERITY_BORDERS: Record<string, string> = {
  critical: 'border-l-rose-500',
  high: 'border-l-rose-500',
  medium: 'border-l-amber-500',
  low: 'border-l-sky-500',
};

const EXPORTS = [
  { format: 'html', label: 'Report (HTML)' },
  { format: 'md', label: 'Markdown' },
  { format: 'confluence', label: 'Confluence storage format (XML)' },
  { format: 'csv', label: 'Findings (CSV)' },
  { format: 'dependabot-csv', label: 'Dependabot PRs (CSV)' },
  { format: 'snyk-csv', label: 'Snyk vulnerabilities (CSV)' },
  { format: 'json', label: 'Data (JSON)' },
];

function StatusPill({ status }: { status: string }) {
  return <Badge variant={STATUS_VARIANTS[status] ?? 'secondary'}>{status}</Badge>;
}

function EnvBadge({ env, dim }: { env: string; dim?: boolean }) {
  return (
    <Badge variant="outline" className={cn(`env-${env}`, dim && 'opacity-40')}>
      {env}
    </Badge>
  );
}

function ErrorAlert({ message }: { message: string }) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

function Stat({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <Card className="gap-1 py-4">
      <CardContent className="flex flex-col gap-1 px-4">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground [&_svg]:size-3.5">
          {icon} {label}
        </span>
        <span className="truncate text-sm font-medium">{children}</span>
      </CardContent>
    </Card>
  );
}

export interface InstructionsView {
  template: string;
  custom: boolean;
  builtin: string;
  variables: Record<string, string>;
}

function InstructionsEditor({ onClose }: { onClose: () => void }) {
  const view = useLoad<InstructionsView>('/api/monitoring/instructions');
  const [text, setText] = useState<string>();
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  useEffect(() => {
    if (view.data && text === undefined) {
      setText(view.data.template);
    }
  }, [view.data, text]);

  if (!view.data || text === undefined) {
    return <div className="page">{view.error ? <ErrorAlert message={view.error} /> : <Spinner />}</div>;
  }
  const builtin = text.trim() === view.data.builtin.trim();
  const save = async (): Promise<void> => {
    setError(undefined);
    try {
      const saved = await put<{ template: string; custom: boolean }>('/api/monitoring/instructions', { template: text });
      setText(saved.template);
      setMessage(saved.custom ? 'Saved. The next monitoring run uses these instructions.' : 'Saved. The next monitoring run uses the built-in instructions.');
      view.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const showPreview = async (): Promise<void> => {
    setError(undefined);
    try {
      setPreview((await post<{ prompt: string }>('/api/monitoring/instructions/preview', { template: text })).prompt);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title="Monitoring instructions"
        description="What the monitoring agent is told to do. Changes apply to the next run, without redeploying the app."
        actions={
          <>
            <Button onClick={() => void save()}>
              <SaveIcon /> Save
            </Button>
            <Button variant="outline" onClick={() => void showPreview()}>
              <ScrollTextIcon /> Preview
            </Button>
            <Button variant="outline" disabled={builtin} onClick={() => (setText(view.data!.builtin), setPreview(undefined))} title="Replace the text with the built-in instructions (save to apply)">
              <RotateCcwIcon /> Reset to built-in
            </Button>
            <Button variant="ghost" onClick={onClose}>
              <XIcon /> Close
            </Button>
          </>
        }
      />
      {error && <ErrorAlert message={error} />}
      {message && !error && (
        <Alert variant="info">
          <InfoIcon />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Instructions</CardTitle>
            <CardAction>
              <Badge variant={builtin ? 'secondary' : 'warning'}>{builtin ? 'built-in' : 'customized'}</Badge>
            </CardAction>
          </CardHeader>
          <CardContent>
            <Textarea className="min-h-[65vh] bg-code font-mono text-xs" value={text} onChange={(e) => (setText(e.target.value), setMessage(undefined))} spellCheck={false} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Variables</CardTitle>
            <CardDescription>
              <code>{'{{name}}'}</code> inserts a value. <code>{'{{#if name}}...{{else}}...{{/if}}'}</code> keeps a block when the value is set; a line holding only a block tag is removed. The
              instructions must mention <code>submit_report</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-xs">
            {Object.entries(view.data.variables).map(([name, description]) => (
              <div key={name}>
                <code className="font-medium">{`{{${name}}}`}</code>
                <div className="text-muted-foreground">{description}</div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
      {preview !== undefined && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Preview for the current configuration</CardTitle>
            <CardDescription>As the agent would receive it now, assuming every MCP server is connected.</CardDescription>
          </CardHeader>
          <CardContent>
            <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-code p-3 font-mono text-xs">{preview}</pre>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function Setup({
  initial,
  defaults,
  onSaved,
  onCancel,
}: {
  initial?: MonitoringConfig;
  defaults?: Overview['defaults'];
  onSaved: () => void;
  onCancel?: () => void;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [services, setServices] = useState<string[]>(initial?.services ?? []);
  const [envs, setEnvs] = useState<string[]>(initial?.envs ?? []);
  const [serviceSearch, setServiceSearch] = useState('');
  const [envSearch, setEnvSearch] = useState('');
  const [schedule, setSchedule] = useState<Schedule>(initial?.schedule ?? { type: 'daily', time: '06:30', weekdays: [1, 2, 3, 4, 5] });
  const [timezone, setTimezone] = useState(initial?.timezone ?? browserTimeZone());
  const [windowStartHour, setWindowStartHour] = useState(initial?.windowStartHour ?? 6);
  const [timeoutMinutes, setTimeoutMinutes] = useState(initial?.timeoutMinutes ?? 120);
  const [githubOrgs, setGithubOrgs] = useState<string[]>(initial?.githubOrgs ?? ['acme']);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [checkDependabot, setCheckDependabot] = useState(initial?.checkDependabot ?? true);
  const [checkSnyk, setCheckSnyk] = useState(initial?.checkSnyk ?? true);
  const [snykTargets, setSnykTargets] = useState((initial?.snykTargets ?? defaults?.snykTargets ?? []).join(', '));
  const [snykReportUrl, setSnykReportUrl] = useState(initial?.snykReportUrl ?? defaults?.snykReportUrl ?? '');
  const [serviceRepos, setServiceRepos] = useState<Record<string, string>>(initial?.serviceRepos ?? {});
  const mcp = useLoad<McpStatus[]>('/api/mcp');
  const hasSnyk = (mcp.data ?? []).some((s) => s.catalogId === 'snyk' && s.enabled);
  const hasGithub = (mcp.data ?? []).some((s) => s.catalogId === 'github' && s.enabled);
  const githubRepos = useLoad<GithubRepoOption[]>('/api/github/repos');
  const githubOrgList = useLoad<string[]>('/api/github/orgs');

  const load = (refresh: boolean): void => {
    setLoading(true);
    setError(undefined);
    get<Catalog>(`/api/monitoring/catalog${refresh ? '?refresh=1' : ''}`)
      .then(setCatalog)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => load(false), []);

  const serviceList = useMemo(() => {
    const q = serviceSearch.trim().toLowerCase();
    const list = (catalog?.services ?? []).filter((s) => !q || s.name.toLowerCase().includes(q));
    // Selected services first so they stay visible while searching.
    return [...list.filter((s) => services.includes(s.name)), ...list.filter((s) => !services.includes(s.name))];
  }, [catalog, serviceSearch, services]);
  const envList = useMemo(() => {
    const q = envSearch.trim().toLowerCase();
    return (catalog?.envs ?? []).filter((e) => !q || e.env.toLowerCase().includes(q));
  }, [catalog, envSearch]);
  const pairs = (catalog?.services ?? []).filter((s) => services.includes(s.name)).reduce((n, s) => n + s.envs.filter((e) => envs.includes(e.env)).length, 0);
  const toggle = (list: string[], set: (l: string[]) => void, value: string): void => set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  const save = async (): Promise<void> => {
    try {
      await put('/api/monitoring/config', {
        services,
        envs,
        schedule,
        timezone,
        windowStartHour,
        timeoutMinutes,
        githubOrgs,
        enabled,
        checkDependabot,
        checkSnyk,
        snykTargets: snykTargets
          .split(/[,\n]/)
          .map((t) => t.trim())
          .filter(Boolean),
        snykReportUrl: snykReportUrl.trim(),
        serviceRepos: Object.fromEntries(Object.entries(serviceRepos).filter(([s]) => services.includes(s))),
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const rowClass = 'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm font-normal hover:bg-accent';

  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title={initial ? 'Edit monitoring' : 'Set up daily monitoring'}
        description="Pick the services and environments to watch. They come from Datadog (services that logged in the last 7 days)."
        actions={
          <>
            <Button variant="outline" disabled={loading} onClick={() => load(true)}>
              {loading ? <Spinner /> : <RefreshCwIcon />}
              {loading ? 'Loading from Datadog...' : 'Reload from Datadog'}
            </Button>
            {onCancel && (
              <Button variant="ghost" onClick={onCancel}>
                <XIcon /> Cancel
              </Button>
            )}
          </>
        }
      />
      {error && <ErrorAlert message={error} />}
      {loading && !catalog && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> Loading services and environments from Datadog...
        </div>
      )}
      {catalog && (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Card>
            <CardHeader>
              <CardTitle>Services</CardTitle>
              <CardDescription>{services.length} selected</CardDescription>
              <CardAction className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setServices([...new Set([...services, ...serviceList.map((s) => s.name)])])}>
                  Select shown
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setServices([])}>
                  Clear
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input className="pl-9" placeholder="Search services..." value={serviceSearch} onChange={(e) => setServiceSearch(e.target.value)} />
              </div>
              <div className="flex max-h-[420px] flex-col gap-px overflow-auto">
                {serviceList.map((s) => (
                  <label key={s.name} className={cn(rowClass, services.includes(s.name) && 'bg-accent/60')}>
                    <Checkbox checked={services.includes(s.name)} onCheckedChange={() => toggle(services, setServices, s.name)} />
                    <span className="min-w-0 flex-1 truncate">{s.name}</span>
                    <span className="flex flex-wrap justify-end gap-1">
                      {s.envs.map((e) => (
                        <EnvBadge key={e.env} env={e.env} dim={!envs.includes(e.env)} />
                      ))}
                    </span>
                  </label>
                ))}
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Environments</CardTitle>
              <CardDescription>{envs.length} selected</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input className="pl-9" placeholder="Search environments..." value={envSearch} onChange={(e) => setEnvSearch(e.target.value)} />
              </div>
              <div className="flex max-h-[300px] flex-col gap-px overflow-auto">
                {envList.map((e) => (
                  <label key={e.env} className={cn(rowClass, envs.includes(e.env) && 'bg-accent/60')}>
                    <Checkbox checked={envs.includes(e.env)} onCheckedChange={() => toggle(envs, setEnvs, e.env)} />
                    <span className="min-w-0 flex-1 truncate">{e.env}</span>
                    <span className="text-xs text-muted-foreground">{e.services} services</span>
                  </label>
                ))}
              </div>
            </CardContent>
            <CardFooter className="text-xs text-muted-foreground">
              {pairs} service/environment combinations will be checked. Catalog loaded {timeAgo(catalog.fetchedAt)}.
            </CardFooter>
          </Card>
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldAlertIcon className="size-4" /> Dependencies and security
          </CardTitle>
          <CardDescription>Open Dependabot pull requests and Snyk vulnerability reports of each service repository.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <Field
            label="GitHub organizations"
            hint={
              githubOrgList.error
                ? `Could not list your organizations (${githubOrgList.error}); type them instead.`
                : 'Where the agent searches code, and whose repositories are suggested first below.'
            }
          >
            {githubOrgList.loading && !githubOrgList.data ? (
              <span className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner /> Loading your GitHub organizations...
              </span>
            ) : (
              <GithubOrgSelect value={githubOrgs} onChange={setGithubOrgs} orgs={githubOrgList.data} />
            )}
          </Field>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="flex items-start gap-3 rounded-lg border p-4">
              <Switch id="monitoring-dependabot" checked={checkDependabot} onCheckedChange={setCheckDependabot} />
              <div className="flex flex-col gap-1">
                <Label htmlFor="monitoring-dependabot">Dependabot pull requests</Label>
                <span className="text-xs text-muted-foreground">Lists open PRs with their checks, conflicts and reviews, and flags the ones ready to merge.</span>
                {!hasGithub && mcp.data && <span className="text-xs text-amber-600 dark:text-amber-300">Needs the GitHub MCP server.</span>}
              </div>
            </div>
            <div className="flex items-start gap-3 rounded-lg border p-4">
              <Switch id="monitoring-snyk" checked={checkSnyk} onCheckedChange={setCheckSnyk} />
              <div className="flex flex-col gap-1">
                <Label htmlFor="monitoring-snyk">Snyk vulnerability reports</Label>
                <span className="text-xs text-muted-foreground">Open issues per Snyk project with severity, fix version and the Dependabot PR that fixes it.</span>
                {!hasSnyk && mcp.data && (
                  <span className="text-xs text-amber-600 dark:text-amber-300">
                    Add the <b>Snyk reports</b> server on the{' '}
                    <a href="#/mcp" className="underline">
                      MCP servers
                    </a>{' '}
                    page (needs a Snyk API token).
                  </span>
                )}
              </div>
            </div>
          </div>
          {checkSnyk && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Snyk project targets" hint="Comma-separated, like the Project target filter of the Snyk Issues detail report. Empty = the targets named after each service repository.">
                <Input value={snykTargets} placeholder="Acme_Billing_Api, Acme_Billing_Api_Code" onChange={(e) => setSnykTargets(e.target.value)} />
              </Field>
              <Field label="Snyk report link" hint="Linked from the monitoring report so you can open the full Snyk report.">
                <div className="flex items-center gap-2">
                  <Input value={snykReportUrl} placeholder="https://app.snyk.io/org/.../analytics/reports/issues-detail?..." onChange={(e) => setSnykReportUrl(e.target.value)} />
                  {/^https:\/\//i.test(snykReportUrl.trim()) && (
                    <Button variant="outline" size="sm" asChild>
                      <a href={snykReportUrl.trim()} target="_blank" rel="noreferrer" className="no-underline hover:no-underline">
                        Open <ExternalLinkIcon />
                      </a>
                    </Button>
                  )}
                </div>
              </Field>
            </div>
          )}
          {services.length > 0 && (checkDependabot || checkSnyk) && (
            <Field
              label="GitHub repository per service"
              hint={
                githubRepos.error
                  ? `Could not list your GitHub repositories (${githubRepos.error}); type owner/repo and press Enter.`
                  : 'Search and pick one or more repositories. Leave empty to let the agent find it (you can save what it found from a report).'
              }
            >
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {services.map((s) => (
                  <div key={s} className="flex items-center gap-2">
                    <span className="w-44 shrink-0 truncate text-sm" title={s}>
                      {s}
                    </span>
                    <GithubRepoSelect
                      placeholder={githubRepos.loading && !githubRepos.data ? 'Loading repositories...' : 'auto-detect, or search...'}
                      value={serviceRepos[s] ?? ''}
                      onChange={(v) => setServiceRepos({ ...serviceRepos, [s]: v })}
                      repos={githubRepos.data}
                      orgs={githubOrgs}
                    />
                  </div>
                ))}
              </div>
            </Field>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CalendarClockIcon className="size-4" /> Schedule
          </CardTitle>
          <CardDescription>Runs while the app is running.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field label="Frequency">
              <NativeSelect
                value={schedule.type}
                onChange={(e) =>
                  setSchedule(e.target.value === 'daily' ? { type: 'daily', time: '06:30', weekdays: [1, 2, 3, 4, 5] } : e.target.value === 'interval' ? { type: 'interval', hours: 6 } : { type: 'manual' })
                }
              >
                <option value="daily">Daily</option>
                <option value="interval">Every N hours</option>
                <option value="manual">Manual only</option>
              </NativeSelect>
            </Field>
            {schedule.type === 'daily' && (
              <Field label="Time">
                <Input type="time" value={schedule.time} onChange={(e) => setSchedule({ ...schedule, time: e.target.value })} />
              </Field>
            )}
            {schedule.type === 'interval' && (
              <Field label="Hours">
                <Input type="number" min={1} value={schedule.hours} onChange={(e) => setSchedule({ type: 'interval', hours: Number(e.target.value) })} />
              </Field>
            )}
            <Field label="Time zone">
              <TimeZoneInput value={timezone} onChange={setTimezone} />
            </Field>
          </div>
          {schedule.type === 'daily' && (
            <Field label="Days">
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAYS.map((d, i) => (
                  <Button
                    key={d}
                    size="sm"
                    variant={schedule.weekdays.includes(i) ? 'default' : 'outline'}
                    aria-pressed={schedule.weekdays.includes(i)}
                    onClick={() => setSchedule({ ...schedule, weekdays: schedule.weekdays.includes(i) ? schedule.weekdays.filter((w) => w !== i) : [...schedule.weekdays, i].sort() })}
                  >
                    {d}
                  </Button>
                ))}
              </div>
            </Field>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field
              label="Window boundary (hour)"
              hint={`Each run checks from ${windowStartHour}:00 the previous day to ${windowStartHour}:00 today; on Mondays it starts Friday at ${windowStartHour}:00.`}
            >
              <Input type="number" min={0} max={23} value={windowStartHour} onChange={(e) => setWindowStartHour(Number(e.target.value))} />
            </Field>
            <Field label="Timeout (minutes)">
              <Input type="number" min={10} value={timeoutMinutes} onChange={(e) => setTimeoutMinutes(Number(e.target.value))} />
            </Field>
          </div>
          <div className="flex items-center gap-2">
            <Switch id="monitoring-enabled" checked={enabled} onCheckedChange={setEnabled} />
            <Label htmlFor="monitoring-enabled">Scheduled runs enabled</Label>
          </div>
        </CardContent>
        <CardFooter className="justify-end border-t">
          <Button disabled={!services.length || !envs.length} onClick={() => void save()}>
            Save monitoring
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

function IssueAction({ issue, onDone }: { issue: Issue; onDone: () => void }) {
  if (issue.action === 'github-signin' || issue.action === 'azure-signin' || issue.action === 'windows-signin') {
    return (
      <Button size="xs" onClick={() => (window.location.hash = '/settings/accounts')}>
        Sign in
      </Button>
    );
  }
  if (issue.action === 'oauth') {
    return (
      <Button
        size="xs"
        onClick={() =>
          void post<{ url: string }>(`/api/mcp/${issue.server}/oauth/start`)
            .then((r) => r.url && window.open(r.url, '_blank', 'noopener'))
            .finally(onDone)
        }
      >
        Sign in
      </Button>
    );
  }
  if (issue.action === 'configure') {
    return (
      <Button size="xs" onClick={() => (window.location.hash = '/mcp')}>
        Configure
      </Button>
    );
  }
  return (
    <Button size="xs" variant="outline" onClick={() => void post(`/api/mcp/${issue.server}/reconnect`).catch(() => undefined).finally(onDone)}>
      Reconnect
    </Button>
  );
}

function ActiveBanner({ rec, onChange }: { rec: ReportRecord; onChange: () => void }) {
  if (rec.status === 'checking') {
    return (
      <Alert variant="info">
        <Spinner />
        <AlertDescription>Waiting for all MCP servers to start, then checking what the monitoring needs...</AlertDescription>
      </Alert>
    );
  }
  if (rec.status === 'waiting') {
    const blocking = rec.issues.some((i) => i.blocking);
    return (
      <Alert variant="warning">
        <ShieldAlertIcon />
        <AlertTitle>Action needed before the monitoring starts</AlertTitle>
        <AlertDescription className="w-full gap-3">
          <div className="flex w-full flex-col gap-1.5">
            {rec.issues.map((i) => (
              <div key={i.server} className="flex min-w-0 items-center gap-2 rounded-md border bg-background/60 px-2.5 py-1.5 text-foreground">
                <span className={cn('size-2 shrink-0 rounded-full', i.blocking ? 'bg-rose-500' : 'bg-amber-500')} />
                <span className="font-medium">{i.server}</span>
                <Badge variant="outline">{i.state}</Badge>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={i.error}>
                  {i.error}
                </span>
                <IssueAction issue={i} onDone={onChange} />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void post(`/api/monitoring/reports/${rec.id}/continue`, { force: false }).then(onChange)}>
              <RefreshCwIcon /> Check again
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={blocking}
              title={blocking ? 'Datadog is required' : 'Skip the servers above'}
              onClick={() => void post(`/api/monitoring/reports/${rec.id}/continue`, { force: true }).then(onChange)}
            >
              Run without them
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void post(`/api/monitoring/reports/${rec.id}/cancel`).then(onChange)}>
              Cancel
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    );
  }
  return null;
}

async function copyForConfluence(id: string): Promise<string> {
  const html = await getText(`/api/monitoring/reports/${id}/export?format=html`);
  const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? html;
  const md = await getText(`/api/monitoring/reports/${id}/export?format=md`);
  if ('ClipboardItem' in window && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([body], { type: 'text/html' }), 'text/plain': new Blob([md], { type: 'text/plain' }) })]);
  } else {
    await navigator.clipboard.writeText(md);
  }
  return 'Copied. Paste into a Confluence page: headings, tables, status and code blocks are kept.';
}

/** Correlation id: click opens Datadog filtered by it; the button copies it. */
function CorrelationId({ id, url }: { id: string; url?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-2 font-mono text-xs">
      <span className="shrink-0 text-muted-foreground">CorrelationId</span>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="truncate font-medium" title="Open the logs of this correlation id in Datadog">
          {id}
        </a>
      ) : (
        <span className="truncate font-medium">{id}</span>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-6"
        aria-label="Copy correlation id"
        title={copied ? 'Copied' : 'Copy correlation id'}
        onClick={() =>
          void navigator.clipboard.writeText(id).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? <ClipboardCheckIcon className="text-emerald-500" /> : <CopyIcon />}
      </Button>
    </span>
  );
}

function LogTable({ logs }: { logs: LogEntry[] }) {
  return (
    <div className="flex flex-col gap-1 text-sm">
      <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground [&_svg]:size-3.5">
        <ScrollTextIcon /> Logs ({logs.length})
      </span>
      <div className="flex flex-col divide-y rounded-md border">
        {logs.map((l, i) => (
          <div key={i} className="flex flex-col gap-1.5 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {l.timestamp && <span className="font-mono">{l.timestamp}</span>}
              {l.service && <span className="font-medium text-foreground">{l.service}</span>}
              {l.env && <EnvBadge env={l.env} />}
              {l.status && <Badge variant={l.status === 'error' ? 'destructive' : 'secondary'}>{l.status}</Badge>}
              {l.url && (
                <a href={l.url} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1">
                  Open in Datadog <ExternalLinkIcon className="size-3" />
                </a>
              )}
            </div>
            <div className="break-all font-mono text-xs">{l.message.length > 600 ? `${l.message.slice(0, 600)}...` : l.message}</div>
            {l.correlationId ? (
              <CorrelationId id={l.correlationId} url={l.correlationUrl} />
            ) : (
              <span className="text-xs text-muted-foreground">No correlation id in this log.</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function FindingCard({ f, reportId, repos, navigate, onChange }: { f: Finding; reportId: string; repos: string[]; navigate: (p: string) => void; onChange: () => void }) {
  const [repo, setRepo] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const delegate = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const run = await post<{ id: string }>(`/api/monitoring/reports/${reportId}/findings/${f.id}/fix`, repo ? { repo } : {});
      onChange();
      navigate(`/runs/${run.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const section = 'flex flex-col gap-1 text-sm';
  const sectionTitle = 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground [&_svg]:size-3.5';
  return (
    <Card className={cn('gap-4 border-l-4 py-4', SEVERITY_BORDERS[f.severity] ?? 'border-l-muted-foreground')}>
      <CardHeader className="px-4">
        <CardTitle className="flex flex-wrap items-center gap-2 leading-snug">
          <StatusPill status={f.severity} /> {f.title}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="font-medium text-foreground">{f.service}</span>
          <EnvBadge env={f.env} />
          <Badge variant="secondary">{f.category}</Badge>
          {f.occurrences !== undefined && <span>{f.occurrences} occurrences</span>}
          {(f.firstSeen || f.lastSeen) && (
            <span>
              first {f.firstSeen ?? '?'} - last {f.lastSeen ?? '?'}
            </span>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-4">
        <Markdown text={f.description} />
        {f.rootCause && (
          <div className={section}>
            <span className={sectionTitle}>
              <ActivityIcon /> Likely root cause
            </span>
            <Markdown text={f.rootCause} />
          </div>
        )}
        {f.dataAnalysis && (
          <div className={section}>
            <span className={sectionTitle}>
              <DatabaseIcon /> Data analysis
            </span>
            <Markdown text={f.dataAnalysis} />
          </div>
        )}
        {f.proposedFix && (
          <div className={section}>
            <span className={sectionTitle}>Proposed fix ({f.fixType})</span>
            <Markdown text={f.proposedFix} />
          </div>
        )}
        {f.dataFixScript && (
          <div className={cn(section, 'gap-2')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={sectionTitle}>
                <DatabaseIcon /> Data fix script {[f.dataFixScript.server, f.dataFixScript.database].filter(Boolean).join(' / ')}
              </span>
              <Button
                variant="outline"
                size="xs"
                onClick={() =>
                  void navigator.clipboard.writeText(f.dataFixScript!.script).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  })
                }
              >
                {copied ? <ClipboardCheckIcon /> : <CopyIcon />} Copy script
              </Button>
            </div>
            <Alert variant="warning">
              <TriangleAlertIcon />
              <AlertDescription>Suggestion only: review it and run it yourself with the right permissions. The app never runs it.</AlertDescription>
            </Alert>
            <pre className="max-h-96 overflow-auto rounded-md border bg-code p-3 font-mono text-xs">{f.dataFixScript.script}</pre>
            {f.dataFixScript.rollback && (
              <details className="rounded-md border px-3 py-2">
                <summary className="cursor-pointer text-xs font-medium">Rollback</summary>
                <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-code p-3 font-mono text-xs">{f.dataFixScript.rollback}</pre>
              </details>
            )}
            {f.dataFixScript.notes && <div className="text-xs text-muted-foreground">{f.dataFixScript.notes}</div>}
          </div>
        )}
        {f.codeFix && (
          <div className={cn(section, 'gap-2')}>
            <span className={sectionTitle}>
              <CodeIcon /> Code fix
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{f.codeFix.repository}</span>
              <span className="text-xs text-muted-foreground">{f.codeFix.files.join(', ')}</span>
            </div>
            <Markdown text={f.codeFix.description} />
            {f.codeFix.patch && <pre className="max-h-96 overflow-auto rounded-md border bg-code p-3 font-mono text-xs">{f.codeFix.patch}</pre>}
            <div className="flex flex-wrap items-center gap-2">
              {f.fixRunId ? (
                <Button size="sm" onClick={() => navigate(`/runs/${f.fixRunId}`)}>
                  <GitPullRequestIcon /> Open fix run
                </Button>
              ) : (
                <>
                  <NativeSelect size="sm" className="w-72" value={repo} onChange={(e) => setRepo(e.target.value)} title="Repository">
                    <option value="">{f.codeFix.repository} (from the finding)</option>
                    {repos.map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </NativeSelect>
                  <Button size="sm" disabled={busy} onClick={() => confirm(`Let Copilot fix "${f.title}" in a new branch and open a pull request?`) && void delegate()}>
                    {busy ? <Spinner /> : <GitPullRequestIcon />} Delegate fix to Copilot (PR)
                  </Button>
                </>
              )}
            </div>
            {error && <ErrorAlert message={error} />}
          </div>
        )}
        {(f.logs?.length ?? 0) > 0 && <LogTable logs={f.logs!} />}
        {f.evidence.length > 0 && (
          <details className="rounded-md border px-3 py-2">
            <summary className="cursor-pointer text-xs font-medium">Evidence ({f.evidence.length})</summary>
            <ul className="mt-2 flex list-disc flex-col gap-1 pl-5">
              {f.evidence.map((e, i) => (
                <li key={i} className="break-all font-mono text-xs">
                  {e}
                </li>
              ))}
            </ul>
          </details>
        )}
        {f.links.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {f.links.map((l) => (
              <Button key={l} asChild variant="outline" size="xs" className="max-w-full">
                <a href={l} target="_blank" rel="noreferrer">
                  <ExternalLinkIcon />
                  <span className="truncate">{l.length > 70 ? `${l.slice(0, 70)}...` : l}</span>
                </a>
              </Button>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ReportView({ id, navigate }: { id: string; navigate: (p: string) => void }) {
  const rec = useLoad<ReportRecord>(`/api/monitoring/reports/${id}`, [id]);
  const current = useLoad<Overview>('/api/monitoring');
  const settings = useLoad<SettingsView>('/api/settings');
  const [message, setMessage] = useState<string>();
  const [severity, setSeverity] = useState('');
  useEvents('monitoring', (e) => {
    if ((e.data as { id?: string }).id === id) {
      rec.reload();
    }
  });
  const r = rec.data;
  if (!r) {
    return rec.error ? (
      <ErrorAlert message={rec.error} />
    ) : (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner /> Loading...
      </div>
    );
  }
  const report = r.report;
  const findings = (report?.findings ?? []).filter((f) => !severity || f.severity === severity).sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const findingsHigh = (report?.findings ?? []).some((f) => f.severity === 'critical' || f.severity === 'high');
  const securityAttention =
    (report?.dependabot ?? []).filter((p) => p.ready || p.checks === 'failing').length + (report?.vulnerabilities ?? []).reduce((n, v) => n + v.critical + v.high, 0);
  const missingRepos = (report?.repositories ?? []).filter((x) => r.config.services.includes(x.service) && !current.data?.config?.serviceRepos?.[x.service]);
  const saveRepos = async (): Promise<void> => {
    const config = current.data?.config;
    if (!config) {
      return;
    }
    const add = Object.fromEntries(missingRepos.map((m) => [m.service, missingRepos.filter((x) => x.service === m.service).map((x) => x.repository).join(', ')]));
    try {
      await put('/api/monitoring/config', { serviceRepos: { ...(config.serviceRepos ?? {}), ...add } });
      current.reload();
      setMessage('Repositories saved; the next runs use them directly.');
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card className="gap-3">
        <CardHeader>
          <CardTitle className="text-base">
            {fmt(r.windowFrom, r.config.timezone)} to {fmt(r.windowTo, r.config.timezone)}
          </CardTitle>
          <CardDescription className="flex flex-wrap items-center gap-2 text-xs">
            <StatusBadge status={r.status} />
            {report && <StatusPill status={report.overallStatus} />}
            <span>{r.trigger}</span>
            <span>{timeAgo(r.createdAt)}</span>
            {r.runId && (
              <Button variant="link" size="xs" className="h-auto p-0" onClick={() => navigate(`/runs/${r.runId}`)}>
                agent run
              </Button>
            )}
          </CardDescription>
          {report && (
            <CardAction className="flex flex-wrap gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm">
                    <DownloadIcon /> Download / export
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>Export report</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {EXPORTS.map((x) => (
                    <DropdownMenuItem
                      key={x.format}
                      onSelect={() => void download(`/api/monitoring/reports/${id}/export?format=${x.format}`, `monitoring-${id}-${x.format}.${x.format === 'confluence' ? 'xml' : x.format.replace(/^.*-/, '')}`)}
                    >
                      {x.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="outline" size="sm" onClick={() => void copyForConfluence(id).then(setMessage).catch((e: Error) => setMessage(e.message))}>
                <CopyIcon /> Copy for Confluence
              </Button>
            </CardAction>
          )}
        </CardHeader>
        {(message || r.error || (r.issues.length > 0 && r.status !== 'waiting')) && (
          <CardContent className="flex flex-col gap-2">
            {message && (
              <Alert variant="info">
                <InfoIcon />
                <AlertDescription>{message}</AlertDescription>
              </Alert>
            )}
            {r.error && <ErrorAlert message={r.error} />}
            {r.issues.length > 0 && r.status !== 'waiting' && (
              <Alert variant="warning" className="py-2">
                <TriangleAlertIcon />
                <AlertDescription className="text-xs">
                  {r.issues.map((i) => (
                    <div key={i.server}>
                      Ran without <span className="font-medium">{i.server}</span>
                      {i.error ? `: ${i.error}` : ''}
                    </div>
                  ))}
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        )}
      </Card>
      {r.status === 'running' && r.runId && (
        <div className="test-run">
          <RunPanel id={r.runId} compact />
        </div>
      )}
      {report && (
        <Tabs defaultValue="overview" className="gap-4">
          <TabsList className="h-10">
            <TabsTrigger value="overview" className="px-4">
              <ActivityIcon /> Overview
            </TabsTrigger>
            <TabsTrigger value="findings" className="px-4">
              <TriangleAlertIcon /> Findings
              <Badge variant={findingsHigh ? 'destructive' : 'secondary'} className="ml-1">
                {report.findings.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="security" className="px-4">
              <ShieldAlertIcon /> Dependencies & security
              {securityAttention > 0 && (
                <Badge variant="warning" className="ml-1">
                  {securityAttention}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="overview" className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Summary</CardTitle>
            </CardHeader>
            <CardContent>
              <Markdown text={report.summary} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Service health</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Service</TableHead>
                    <TableHead>Env</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Errors</TableHead>
                    <TableHead>Change</TableHead>
                    <TableHead className="text-right">p95 ms</TableHead>
                    <TableHead>Change</TableHead>
                    <TableHead>Notes</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.services.map((s, i) => (
                    <TableRow key={i}>
                      <TableCell className="font-medium">{s.service}</TableCell>
                      <TableCell>
                        <EnvBadge env={s.env} />
                      </TableCell>
                      <TableCell>
                        <StatusPill status={s.status} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{s.errorCount ?? ''}</TableCell>
                      <TableCell>{s.errorChange ?? ''}</TableCell>
                      <TableCell className="text-right tabular-nums">{s.p95LatencyMs ?? ''}</TableCell>
                      <TableCell>{s.latencyChange ?? ''}</TableCell>
                      <TableCell className="whitespace-normal text-xs text-muted-foreground">{s.notes ?? ''}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          {report.incidents.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Incidents</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>ID</TableHead>
                      <TableHead>Title</TableHead>
                      <TableHead>Severity</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.incidents.map((i) => (
                      <TableRow key={i.id}>
                        <TableCell className="font-medium">
                          {i.url ? (
                            <a className="inline-flex items-center gap-1 text-primary hover:underline" href={i.url} target="_blank" rel="noreferrer">
                              {i.id} <ExternalLinkIcon className="size-3" />
                            </a>
                          ) : (
                            i.id
                          )}
                        </TableCell>
                        <TableCell className="whitespace-normal">{i.title}</TableCell>
                        <TableCell>{i.severity && <StatusPill status={i.severity} />}</TableCell>
                        <TableCell className="text-muted-foreground">{i.status}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
          {report.performance.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Performance degradations</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Service</TableHead>
                      <TableHead>Env</TableHead>
                      <TableHead>Metric</TableHead>
                      <TableHead>Current</TableHead>
                      <TableHead>Baseline</TableHead>
                      <TableHead>Change</TableHead>
                      <TableHead>Host</TableHead>
                      <TableHead>Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {report.performance.map((p, i) => (
                      <TableRow key={i}>
                        <TableCell className="font-medium">{p.service}</TableCell>
                        <TableCell>
                          <EnvBadge env={p.env} />
                        </TableCell>
                        <TableCell>{p.metric}</TableCell>
                        <TableCell className="tabular-nums">{p.current}</TableCell>
                        <TableCell className="tabular-nums">{p.baseline}</TableCell>
                        <TableCell>{p.change}</TableCell>
                        <TableCell>{p.host ?? ''}</TableCell>
                        <TableCell className="whitespace-normal text-xs text-muted-foreground">{p.notes ?? ''}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
          {report.recommendations.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Recommendations</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
                  {report.recommendations.map((x, i) => (
                    <li key={i}>{x}</li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
          </TabsContent>
          <TabsContent value="findings" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">Findings ({report.findings.length})</h2>
            <NativeSelect size="sm" className="w-44" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              <option value="">All severities</option>
              {SEVERITIES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </NativeSelect>
          </div>
          {findings.length === 0 && <EmptyState icon={<CheckCircle2Icon />} title="No findings." />}
          {findings.map((f) => (
            <FindingCard key={f.id} f={f} reportId={id} repos={settings.data?.repos.map((x) => x.name) ?? []} navigate={navigate} onChange={rec.reload} />
          ))}
          </TabsContent>
          <TabsContent value="security">
            <SecuritySection report={report} missingRepos={missingRepos} onSaveRepos={() => void saveRepos()} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

export function MonitoringPage({ reportId, navigate }: { reportId?: string; navigate: (p: string) => void }) {
  const overview = useLoad<Overview>('/api/monitoring');
  const reports = useLoad<ReportRecord[]>('/api/monitoring/reports?limit=200');
  const [editing, setEditing] = useState(false);
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [error, setError] = useState<string>();
  const reload = (): void => {
    overview.reload();
    reports.reload();
  };
  useEvents('monitoring', reload);

  if (!overview.data) {
    return (
      <div className="page">
        {overview.error ? (
          <ErrorAlert message={overview.error} />
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Loading...
          </div>
        )}
      </div>
    );
  }
  const { config, datadogServer, nextRunAt, latest } = overview.data;
  if (!datadogServer && !config) {
    return (
      <div className="page flex flex-col gap-6">
        <PageHeader title="Daily monitoring" />
        <Alert variant="warning">
          <ServerIcon />
          <AlertTitle>Datadog MCP server required</AlertTitle>
          <AlertDescription>
            <span>
              Monitoring needs the Datadog MCP server. Add it on the{' '}
              <Button variant="link" className="h-auto p-0 text-current underline" onClick={() => navigate('/mcp')}>
                MCP Servers
              </Button>{' '}
              page and sign in.
            </span>
          </AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!config || editing) {
    return (
      <Setup initial={config ?? undefined} defaults={overview.data.defaults} onSaved={() => (setEditing(false), reload())} onCancel={config ? () => setEditing(false) : undefined} />
    );
  }
  if (editingInstructions) {
    return <InstructionsEditor onClose={() => setEditingInstructions(false)} />;
  }
  const runNow = async (): Promise<void> => {
    setError(undefined);
    try {
      const rec = await post<ReportRecord>('/api/monitoring/run', {});
      navigate(`/monitoring/${rec.id}`);
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const active = latest && ['checking', 'waiting', 'running'].includes(latest.status) ? latest : undefined;
  const selected = reportId ?? reports.data?.[0]?.id;
  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title="Daily monitoring"
        description="Checks your Datadog services on a schedule and reports health, incidents, performance and actionable findings."
        actions={
          <>
            <Button onClick={() => void runNow()} title="Run the monitoring now, even if it already ran today">
              {active?.status === 'running' ? <Spinner /> : <PlayIcon />}
              {active?.status === 'running' ? 'Running...' : 'Run now'}
            </Button>
            <Button variant="outline" onClick={() => setEditing(true)}>
              <PencilIcon /> Edit services &amp; schedule
            </Button>
            <Button variant="outline" onClick={() => setEditingInstructions(true)}>
              <ScrollTextIcon /> Instructions
            </Button>
          </>
        }
      />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat icon={<ActivityIcon />} label="Services">
          {config.services.length} services
        </Stat>
        <Stat icon={<ServerIcon />} label="Environments">
          <span className="flex flex-wrap gap-1">
            {config.envs.map((e) => (
              <EnvBadge key={e} env={e} />
            ))}
          </span>
        </Stat>
        <Stat icon={<CalendarClockIcon />} label="Schedule">
          {config.enabled ? describeSchedule(config.schedule) : 'schedule disabled'}
        </Stat>
        <Stat icon={<PlayIcon />} label="Next run">
          {nextRunAt && config.enabled ? new Date(nextRunAt).toLocaleString() : '-'}
        </Stat>
      </div>
      {error && <ErrorAlert message={error} />}
      {active && <ActiveBanner rec={active} onChange={reload} />}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
        <Card className="gap-2 py-3">
          <CardHeader className="px-3">
            <CardTitle className="text-sm">Reports</CardTitle>
          </CardHeader>
          <CardContent className="flex max-h-[75vh] flex-col gap-0.5 overflow-auto px-2">
            {reports.data?.map((r) => (
              <div
                key={r.id}
                className={cn('group flex cursor-pointer flex-col gap-1 rounded-md px-2.5 py-2 hover:bg-accent', r.id === selected && 'bg-accent')}
                onClick={() => navigate(`/monitoring/${r.id}`)}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{fmt(r.windowTo, r.config.timezone)}</span>
                  {r.overallStatus ? <StatusPill status={r.overallStatus} /> : <StatusBadge status={r.status} />}
                </div>
                {(!!r.readyPrs || !!r.criticalVulns || !!r.highVulns) && (
                  <div className="flex flex-wrap gap-1">
                    {!!r.readyPrs && (
                      <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                        {r.readyPrs} PR ready
                      </Badge>
                    )}
                    {!!r.criticalVulns && (
                      <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                        {r.criticalVulns} critical
                      </Badge>
                    )}
                    {!!r.highVulns && (
                      <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                        {r.highVulns} high vulns
                      </Badge>
                    )}
                  </div>
                )}
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="truncate">
                    {r.trigger} - {timeAgo(r.createdAt)}
                  </span>
                  {r.findingCount !== undefined && (
                    <span className="ml-auto whitespace-nowrap">
                      {r.findingCount} findings{r.highCount ? `, ${r.highCount} high` : ''}
                    </span>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={cn('size-6 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100', r.findingCount === undefined && 'ml-auto')}
                    aria-label="Delete report"
                    title="Delete report"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirm('Delete this report?')) {
                        void del(`/api/monitoring/reports/${r.id}`).then(reload);
                      }
                    }}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
            {reports.data?.length === 0 && <p className="px-2 py-6 text-center text-xs text-muted-foreground">No reports yet. Click Run now.</p>}
          </CardContent>
        </Card>
        {selected ? <ReportView id={selected} navigate={navigate} /> : <div />}
      </div>
    </div>
  );
}
