import {
  ActivityIcon,
  CheckCircle2Icon,
  ClipboardCheckIcon,
  CodeIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  InfoIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useState } from 'react';
import { EmptyState } from '@/components/layout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { download, getText, post, put, timeAgo, useEvents, useLoad } from '../../api';
import { Markdown } from '../../components/Markdown';
import { RunPanel, StatusBadge } from '../../components/RunPanel';
import type { SettingsView } from '../../types';
import { SecuritySection } from '../monitoring/Security';
import { EXPORTS, EnvBadge, ErrorAlert, Finding, Issue, LogEntry, Overview, ReportRecord, SEVERITIES, SEVERITY_BORDERS, StatusPill, fmt } from './shared';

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
    <Button
      size="xs"
      variant="outline"
      onClick={() =>
        void post(`/api/mcp/${issue.server}/reconnect`)
          .catch(() => undefined)
          .finally(onDone)
      }
    >
      Reconnect
    </Button>
  );
}

export function ActiveBanner({ rec, onChange }: { rec: ReportRecord; onChange: () => void }) {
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
    await navigator.clipboard.write([
      new ClipboardItem({ 'text/html': new Blob([body], { type: 'text/html' }), 'text/plain': new Blob([md], { type: 'text/plain' }) }),
    ]);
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

function FindingCard({
  f,
  reportId,
  repos,
  navigate,
  onChange,
}: {
  f: Finding;
  reportId: string;
  repos: string[];
  navigate: (p: string) => void;
  onChange: () => void;
}) {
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
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => confirm(`Let Copilot fix "${f.title}" in a new branch and open a pull request?`) && void delegate()}
                  >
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

export function ReportView({ id, navigate }: { id: string; navigate: (p: string) => void }) {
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
  const findings = (report?.findings ?? [])
    .filter((f) => !severity || f.severity === severity)
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const findingsHigh = (report?.findings ?? []).some((f) => f.severity === 'critical' || f.severity === 'high');
  const securityAttention =
    (report?.dependabot ?? []).filter((p) => p.ready || p.checks === 'failing').length +
    (report?.vulnerabilities ?? []).reduce((n, v) => n + v.critical + v.high, 0);
  const missingRepos = (report?.repositories ?? []).filter((x) => r.config.services.includes(x.service) && !current.data?.config?.serviceRepos?.[x.service]);
  const saveRepos = async (): Promise<void> => {
    const config = current.data?.config;
    if (!config) {
      return;
    }
    const add = Object.fromEntries(
      missingRepos.map((m) => [
        m.service,
        missingRepos
          .filter((x) => x.service === m.service)
          .map((x) => x.repository)
          .join(', '),
      ]),
    );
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
                      onSelect={() =>
                        void download(
                          `/api/monitoring/reports/${id}/export?format=${x.format}`,
                          `monitoring-${id}-${x.format}.${x.format === 'confluence' ? 'xml' : x.format.replace(/^.*-/, '')}`,
                        )
                      }
                    >
                      {x.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void copyForConfluence(id)
                    .then(setMessage)
                    .catch((e: Error) => setMessage(e.message))
                }
              >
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
