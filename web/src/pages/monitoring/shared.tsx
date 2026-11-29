import { CircleAlertIcon } from 'lucide-react';
import { type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { type SecurityReport } from '../monitoring/Security';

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
  services: {
    service: string;
    env: string;
    status: string;
    errorCount?: number;
    errorChange?: string;
    p95LatencyMs?: number;
    latencyChange?: string;
    notes?: string;
  }[];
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

export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

export function fmt(iso: string, tz: string): string {
  return new Date(iso).toLocaleString(undefined, { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function describeSchedule(s: Schedule): string {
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

export const SEVERITY_BORDERS: Record<string, string> = {
  critical: 'border-l-rose-500',
  high: 'border-l-rose-500',
  medium: 'border-l-amber-500',
  low: 'border-l-sky-500',
};

export const EXPORTS = [
  { format: 'html', label: 'Report (HTML)' },
  { format: 'md', label: 'Markdown' },
  { format: 'confluence', label: 'Confluence storage format (XML)' },
  { format: 'csv', label: 'Findings (CSV)' },
  { format: 'dependabot-csv', label: 'Dependabot PRs (CSV)' },
  { format: 'snyk-csv', label: 'Snyk vulnerabilities (CSV)' },
  { format: 'json', label: 'Data (JSON)' },
];

export function StatusPill({ status }: { status: string }) {
  return <Badge variant={STATUS_VARIANTS[status] ?? 'secondary'}>{status}</Badge>;
}

export function EnvBadge({ env, dim }: { env: string; dim?: boolean }) {
  return (
    <Badge variant="outline" className={cn(`env-${env}`, dim && 'opacity-40')}>
      {env}
    </Badge>
  );
}

export function ErrorAlert({ message }: { message: string }) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

export function Stat({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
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
