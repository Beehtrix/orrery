import { ActivityIcon, CalendarClockIcon, PencilIcon, PlayIcon, ScrollTextIcon, ServerIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/layout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { del, post, timeAgo, useEvents, useLoad } from '../api';
import { StatusBadge } from '../components/RunPanel';
import { EnvBadge, ErrorAlert, Overview, ReportRecord, Stat, StatusPill, describeSchedule, fmt } from './monitoring/shared';
import { InstructionsEditor, Setup } from './monitoring/MonitoringSetup';
import { ActiveBanner, ReportView } from './monitoring/ReportView';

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
      <Setup
        initial={config ?? undefined}
        defaults={overview.data.defaults}
        onSaved={() => (setEditing(false), reload())}
        onCancel={config ? () => setEditing(false) : undefined}
      />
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
                    className={cn(
                      'size-6 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100',
                      r.findingCount === undefined && 'ml-auto',
                    )}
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
