import { CheckCircle2Icon, ExternalLinkIcon, GitPullRequestIcon, PackageIcon, SaveIcon, ShieldAlertIcon, ShieldCheckIcon, ShieldIcon } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { EmptyState } from '@/components/layout';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { Markdown } from '../../components/Markdown';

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

export interface SecurityReport {
  repositories?: { service: string; repository: string }[];
  dependabot?: DependabotPr[];
  vulnerabilities?: VulnerabilityProject[];
  securitySummary?: string;
}

type Level = 'critical' | 'high' | 'medium' | 'low';
const LEVELS: Level[] = ['critical', 'high', 'medium', 'low'];

const LEVEL_STYLES: Record<Level, string> = {
  critical: 'bg-rose-600 text-white',
  high: 'bg-orange-500 text-white',
  medium: 'bg-amber-400 text-amber-950',
  low: 'bg-zinc-400 text-zinc-950 dark:bg-zinc-500',
};

export function vulnerabilityTotals(vulns: VulnerabilityProject[] = []): Record<Level, number> {
  return Object.fromEntries(LEVELS.map((l) => [l, vulns.reduce((n, v) => n + (v[l] ?? 0), 0)])) as Record<Level, number>;
}

/** Snyk-style C/H/M/L counters. */
export function SeverityCounts({ counts, size = 'sm' }: { counts: Record<Level, number>; size?: 'sm' | 'lg' }) {
  return (
    <div className={cn('overflow-hidden rounded-md border', size === 'lg' ? 'flex w-full' : 'inline-flex')}>
      {LEVELS.map((l) => (
        <span
          key={l}
          title={`${counts[l]} ${l}`}
          className={cn(
            'flex items-center justify-center gap-1 font-semibold tabular-nums',
            size === 'lg' ? 'min-w-0 flex-1 px-1 py-1.5 text-sm' : 'min-w-9 px-1.5 py-0.5 text-xs',
            counts[l] ? LEVEL_STYLES[l] : 'bg-muted text-muted-foreground',
          )}
        >
          {l[0].toUpperCase()}
          <span>{counts[l]}</span>
        </span>
      ))}
    </div>
  );
}

function SeverityBadge({ level }: { level: Level }) {
  return <span className={cn('inline-flex rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase', LEVEL_STYLES[level])}>{level}</span>;
}

const CHECK_VARIANT: Record<DependabotPr['checks'], BadgeVariant> = {
  passing: 'success',
  failing: 'destructive',
  pending: 'info',
  none: 'secondary',
  unknown: 'secondary',
};
const MERGE_VARIANT: Record<DependabotPr['mergeable'], BadgeVariant> = { clean: 'success', conflicts: 'destructive', blocked: 'warning', unknown: 'secondary' };
const UPDATE_VARIANT: Record<DependabotPr['updateType'], BadgeVariant> = { major: 'warning', minor: 'info', patch: 'secondary', unknown: 'outline' };

function prState(p: DependabotPr): { label: string; variant: BadgeVariant } {
  if (p.ready) {
    return { label: 'Ready to merge', variant: 'success' };
  }
  if (p.checks === 'failing') {
    return { label: 'Checks failing', variant: 'destructive' };
  }
  if (p.mergeable === 'conflicts') {
    return { label: 'Conflicts', variant: 'destructive' };
  }
  if (p.checks === 'pending') {
    return { label: 'Checks running', variant: 'info' };
  }
  return { label: 'Not ready', variant: 'warning' };
}

const repoName = (r: string): string => r.split('/').pop() ?? r;

function ExternalLink({ href, children, className }: { href?: string; children: ReactNode; className?: string }) {
  if (!href) {
    return <span className={className}>{children}</span>;
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn('inline-flex items-center gap-1 text-foreground hover:text-primary hover:underline', className)}
    >
      {children}
      <ExternalLinkIcon className="size-3 shrink-0 opacity-60" />
    </a>
  );
}

function DependabotTable({ prs }: { prs: DependabotPr[] }) {
  const [readyOnly, setReadyOnly] = useState(false);
  const shown = useMemo(
    () =>
      [...prs]
        .filter((p) => !readyOnly || p.ready)
        .sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.security) - Number(a.security) || (b.ageDays ?? 0) - (a.ageDays ?? 0)),
    [prs, readyOnly],
  );
  if (!prs.length) {
    return (
      <EmptyState
        icon={<CheckCircle2Icon />}
        title="No open Dependabot pull requests"
        description="Every dependency update of these repositories is merged or closed."
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-end gap-2 text-sm">
        <Switch id="dependabot-ready-only" checked={readyOnly} onCheckedChange={setReadyOnly} />
        <label htmlFor="dependabot-ready-only" className="cursor-pointer text-muted-foreground">
          Ready to merge only
        </label>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Pull request</TableHead>
            <TableHead>Update</TableHead>
            <TableHead>Checks / merge / review</TableHead>
            <TableHead className="text-right">Age</TableHead>
            <TableHead>State</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((p) => {
            const state = prState(p);
            return (
              <TableRow key={`${p.repository}#${p.number}`}>
                <TableCell className="min-w-[280px] max-w-[440px] whitespace-normal align-top">
                  <ExternalLink href={p.url} className="font-medium">
                    #{p.number} {p.title}
                  </ExternalLink>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {repoName(p.repository)}
                    {p.service ? ` · ${p.service}` : ''}
                  </div>
                  {p.notes && (
                    <p className="mt-1 line-clamp-2 text-xs text-muted-foreground" title={p.notes}>
                      {p.notes}
                    </p>
                  )}
                </TableCell>
                <TableCell className="align-top">
                  <div className="flex flex-col gap-1">
                    {p.package && (
                      <span className="max-w-56 truncate font-mono text-xs" title={p.package}>
                        {p.package}
                      </span>
                    )}
                    {(p.fromVersion || p.toVersion) && (
                      <span className="font-mono text-xs text-muted-foreground">
                        {p.fromVersion ?? '?'} → {p.toVersion ?? '?'}
                      </span>
                    )}
                    <div className="flex gap-1">
                      <Badge variant={UPDATE_VARIANT[p.updateType]}>{p.updateType}</Badge>
                      {p.security && (
                        <Badge variant="destructive">
                          <ShieldAlertIcon /> security
                        </Badge>
                      )}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="align-top">
                  <div className="flex flex-col items-start gap-1">
                    <Badge variant={CHECK_VARIANT[p.checks]}>checks {p.checks}</Badge>
                    <Badge variant={MERGE_VARIANT[p.mergeable]}>{p.mergeable === 'clean' ? 'no conflicts' : p.mergeable}</Badge>
                    <span className="text-xs text-muted-foreground">review: {p.review.replace('_', ' ')}</span>
                  </div>
                </TableCell>
                <TableCell className="whitespace-nowrap text-right align-top tabular-nums text-muted-foreground">
                  {p.ageDays !== undefined ? `${p.ageDays} d` : ''}
                </TableCell>
                <TableCell className="whitespace-nowrap align-top">
                  <Badge variant={state.variant}>{state.label}</Badge>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {shown.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">No pull request is ready to merge.</p>}
    </div>
  );
}

function VulnerabilityProjects({ vulns }: { vulns: VulnerabilityProject[] }) {
  const [open, setOpen] = useState<string | undefined>(() => [...vulns].sort((a, b) => b.critical - a.critical || b.high - a.high)[0]?.project);
  if (!vulns.length) {
    return (
      <EmptyState
        icon={<ShieldCheckIcon />}
        title="No Snyk projects reported"
        description="The repositories are not imported in Snyk, or Snyk was not checked for this run."
      />
    );
  }
  const sorted = [...vulns].sort((a, b) => b.critical - a.critical || b.high - a.high || b.medium - a.medium);
  return (
    <div className="flex flex-col divide-y rounded-lg border">
      {sorted.map((v) => {
        const isOpen = open === v.project;
        return (
          <div key={v.project}>
            <button
              type="button"
              data-slot="project-row"
              className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left hover:bg-muted/50"
              aria-expanded={isOpen}
              onClick={() => setOpen(isOpen ? undefined : v.project)}
            >
              <PackageIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">{v.project}</span>
                <span className="text-xs text-muted-foreground">
                  {[
                    v.target,
                    v.service,
                    v.lastTested ? `tested ${new Date(v.lastTested).toLocaleDateString()}` : undefined,
                    `${v.issues.length} issue${v.issues.length === 1 ? '' : 's'} listed`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
              <SeverityCounts counts={{ critical: v.critical, high: v.high, medium: v.medium, low: v.low }} />
            </button>
            {isOpen && (
              <div className="bg-muted/20 px-4 pb-4">
                <div className="flex justify-end py-2">
                  {v.projectUrl && (
                    <Button variant="outline" size="xs" asChild>
                      <a href={v.projectUrl} target="_blank" rel="noreferrer" className="no-underline hover:no-underline">
                        Open in Snyk <ExternalLinkIcon />
                      </a>
                    </Button>
                  )}
                </div>
                {v.issues.length === 0 ? (
                  <p className="py-3 text-center text-sm text-muted-foreground">No critical or high issue listed for this project.</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Severity</TableHead>
                        <TableHead>Issue</TableHead>
                        <TableHead>Package</TableHead>
                        <TableHead>Fix</TableHead>
                        <TableHead>Dependabot</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {v.issues.map((i) => (
                        <TableRow key={i.id + (i.package ?? '')}>
                          <TableCell>
                            <SeverityBadge level={i.severity} />
                          </TableCell>
                          <TableCell className="max-w-[360px] whitespace-normal">
                            <ExternalLink href={i.url}>{i.title}</ExternalLink>
                            <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                              {[
                                i.id,
                                i.cve,
                                i.cwe,
                                i.score !== undefined ? `score ${i.score}` : undefined,
                                i.cvss !== undefined ? `CVSS ${i.cvss}` : undefined,
                                i.exploitMaturity,
                                i.product,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs">{[i.package, i.version].filter(Boolean).join('@')}</TableCell>
                          <TableCell className="text-xs">
                            {i.fixedIn ? (
                              <span className="font-mono text-emerald-700 dark:text-emerald-300">→ {i.fixedIn}</span>
                            ) : i.fixable ? (
                              <Badge variant="success">fix available</Badge>
                            ) : (
                              <Badge variant="secondary">no fix</Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            {i.dependabotPr ? (
                              <Badge variant="info">
                                <GitPullRequestIcon /> #{i.dependabotPr}
                              </Badge>
                            ) : (
                              <span className="text-xs text-muted-foreground">-</span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Dependabot pull requests and Snyk vulnerabilities of the monitored services. */
export function SecuritySection({
  report,
  missingRepos,
  onSaveRepos,
}: {
  report: SecurityReport;
  /** Service-to-repository pairs the agent found that are not in the configuration yet. */
  missingRepos: { service: string; repository: string }[];
  onSaveRepos: () => void;
}) {
  const prs = report.dependabot ?? [];
  const vulns = report.vulnerabilities ?? [];
  const totals = vulnerabilityTotals(vulns);
  const ready = prs.filter((p) => p.ready).length;
  const failing = prs.filter((p) => p.checks === 'failing' || p.mergeable === 'conflicts').length;
  const uncovered = vulns.flatMap((v) => v.issues).filter((i) => (i.severity === 'critical' || i.severity === 'high') && !i.dependabotPr).length;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi icon={<GitPullRequestIcon />} label="Dependabot PRs ready" value={ready} hint={`${prs.length} open`} tone={ready ? 'success' : 'muted'} />
        <Kpi
          icon={<GitPullRequestIcon />}
          label="PRs needing attention"
          value={failing}
          hint="failing checks or conflicts"
          tone={failing ? 'danger' : 'muted'}
        />
        <Card className="gap-1 py-4">
          <CardContent className="flex flex-col gap-2 px-4">
            <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <ShieldIcon className="size-3.5" /> Snyk open issues
            </span>
            <SeverityCounts counts={totals} size="lg" />
          </CardContent>
        </Card>
        <Kpi
          icon={<ShieldAlertIcon />}
          label="Critical/high without a fix PR"
          value={uncovered}
          hint={`${vulns.length} Snyk project${vulns.length === 1 ? '' : 's'}`}
          tone={uncovered ? 'danger' : 'muted'}
        />
      </div>
      {report.securitySummary && (
        <Card>
          <CardContent>
            <Markdown text={report.securitySummary} />
          </CardContent>
        </Card>
      )}
      {missingRepos.length > 0 && (
        <Card className="gap-2 border-dashed py-3">
          <CardContent className="flex flex-wrap items-center gap-3 px-4 text-sm">
            <span className="text-muted-foreground">Repositories found by the agent:</span>
            {missingRepos.map((m) => (
              <Badge key={m.service + m.repository} variant="outline">
                {m.service} → {m.repository}
              </Badge>
            ))}
            <Button size="xs" variant="outline" className="ml-auto" onClick={onSaveRepos}>
              <SaveIcon /> Save to configuration
            </Button>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Dependency updates and vulnerabilities</CardTitle>
          <CardDescription>Current state of the service repositories at the time of the run.</CardDescription>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue={prs.length || !vulns.length ? 'dependabot' : 'snyk'}>
            <TabsList>
              <TabsTrigger value="dependabot">
                <GitPullRequestIcon /> Dependabot
                <Badge variant={ready ? 'success' : 'secondary'} className="ml-1">
                  {ready}/{prs.length}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="snyk">
                <ShieldIcon /> Snyk
                <Badge variant={totals.critical || totals.high ? 'destructive' : 'secondary'} className="ml-1">
                  {totals.critical + totals.high}
                </Badge>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="dependabot">
              <DependabotTable prs={prs} />
            </TabsContent>
            <TabsContent value="snyk">
              <VulnerabilityProjects vulns={vulns} />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}

function Kpi({ icon, label, value, hint, tone }: { icon: ReactNode; label: string; value: number; hint?: string; tone: 'success' | 'danger' | 'muted' }) {
  return (
    <Card className="gap-1 py-4">
      <CardContent className="flex flex-col gap-1 px-4">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground [&_svg]:size-3.5">
          {icon} {label}
        </span>
        <span
          className={cn(
            'text-2xl font-semibold tabular-nums',
            tone === 'success' && 'text-emerald-600 dark:text-emerald-400',
            tone === 'danger' && 'text-rose-600 dark:text-rose-400',
          )}
        >
          {value}
        </span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </CardContent>
    </Card>
  );
}
