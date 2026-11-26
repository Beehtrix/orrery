export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface DataFixScript {
  server?: string;
  database?: string;
  script: string;
  rollback?: string;
  notes?: string;
}

export interface CodeFix {
  repository: string;
  files: string[];
  description: string;
  patch?: string;
}

export interface LogEntry {
  timestamp?: string;
  service?: string;
  env?: string;
  status?: string;
  message: string;
  correlationId?: string;
  traceId?: string;
  /** Datadog Logs, filtered by the correlation id (or the service and message when there is none). Set by the app. */
  url?: string;
  /** Datadog Logs filtered by the correlation id only. Set by the app. */
  correlationUrl?: string;
}

export interface Finding {
  id: string;
  title: string;
  service: string;
  env: string;
  severity: Severity;
  category: 'error' | 'incident' | 'performance' | 'data' | 'infrastructure';
  occurrences?: number;
  firstSeen?: string;
  lastSeen?: string;
  description: string;
  evidence: string[];
  logs: LogEntry[];
  rootCause?: string;
  dataAnalysis?: string;
  fixType: 'code' | 'data' | 'config' | 'infra' | 'none' | 'unknown';
  proposedFix?: string;
  dataFixScript?: DataFixScript;
  codeFix?: CodeFix;
  links: string[];
  /** Set when the fix was delegated to a Copilot run. */
  fixRunId?: string;
}

export interface ServiceHealth {
  service: string;
  env: string;
  status: 'ok' | 'warning' | 'error' | 'unknown';
  errorCount?: number;
  errorChange?: string;
  p95LatencyMs?: number;
  latencyChange?: string;
  notes?: string;
}

export interface PerformanceItem {
  service: string;
  env: string;
  metric: string;
  current: string;
  baseline: string;
  change: string;
  host?: string;
  notes?: string;
}

export interface IncidentItem {
  id: string;
  title: string;
  severity?: string;
  status?: string;
  url?: string;
}

export interface ServiceRepository {
  service: string;
  repository: string;
}

export interface DependabotPr {
  service?: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  package?: string;
  fromVersion?: string;
  toVersion?: string;
  updateType: 'major' | 'minor' | 'patch' | 'unknown';
  security: boolean;
  checks: 'passing' | 'failing' | 'pending' | 'none' | 'unknown';
  mergeable: 'clean' | 'conflicts' | 'blocked' | 'unknown';
  review: 'approved' | 'changes_requested' | 'required' | 'none' | 'unknown';
  ready: boolean;
  createdAt?: string;
  ageDays?: number;
  notes?: string;
}

export interface VulnerabilityIssue {
  id: string;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  package?: string;
  version?: string;
  fixedIn?: string;
  fixable: boolean;
  type?: string;
  cve?: string;
  cwe?: string;
  score?: number;
  product?: string;
  introduced?: string;
  exploitMaturity?: string;
  cvss?: number;
  url?: string;
  dependabotPr?: number;
}

export interface VulnerabilityProject {
  service?: string;
  repository?: string;
  project: string;
  target?: string;
  projectUrl?: string;
  lastTested?: string;
  critical: number;
  high: number;
  medium: number;
  low: number;
  issues: VulnerabilityIssue[];
}

export interface MonitoringReport {
  overallStatus: 'healthy' | 'degraded' | 'incident';
  summary: string;
  services: ServiceHealth[];
  findings: Finding[];
  performance: PerformanceItem[];
  incidents: IncidentItem[];
  recommendations: string[];
  repositories: ServiceRepository[];
  dependabot: DependabotPr[];
  vulnerabilities: VulnerabilityProject[];
  securitySummary?: string;
}

export interface ReportMeta {
  id: string;
  createdAt: number;
  windowFrom: string;
  windowTo: string;
  timezone: string;
  services: string[];
  envs: string[];
}
