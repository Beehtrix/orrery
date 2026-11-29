import {
  CalendarClockIcon,
  ExternalLinkIcon,
  InfoIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ScrollTextIcon,
  SearchIcon,
  ShieldAlertIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Field, PageHeader } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { get, post, put, timeAgo, useLoad } from '../../api';
import { GithubOrgSelect, type GithubRepoOption, GithubRepoSelect } from '../../components/GithubSelect';
import { browserTimeZone, TimeZoneInput } from '../../components/TimeZoneInput';
import type { McpStatus } from '../../types';
import { Catalog, EnvBadge, ErrorAlert, InstructionsView, MonitoringConfig, Overview, Schedule, WEEKDAYS } from './shared';

export function InstructionsEditor({ onClose }: { onClose: () => void }) {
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
            <Button
              variant="outline"
              disabled={builtin}
              onClick={() => (setText(view.data!.builtin), setPreview(undefined))}
              title="Replace the text with the built-in instructions (save to apply)"
            >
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
            <Textarea
              className="min-h-[65vh] bg-code font-mono text-xs"
              value={text}
              onChange={(e) => (setText(e.target.value), setMessage(undefined))}
              spellCheck={false}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Variables</CardTitle>
            <CardDescription>
              <code>{'{{name}}'}</code> inserts a value. <code>{'{{#if name}}...{{else}}...{{/if}}'}</code> keeps a block when the value is set; a line holding
              only a block tag is removed. The instructions must mention <code>submit_report</code>.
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

export function Setup({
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
  const toggle = (list: string[], set: (l: string[]) => void, value: string): void =>
    set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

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
                <span className="text-xs text-muted-foreground">
                  Lists open PRs with their checks, conflicts and reviews, and flags the ones ready to merge.
                </span>
                {!hasGithub && mcp.data && <span className="text-xs text-amber-600 dark:text-amber-300">Needs the GitHub MCP server.</span>}
              </div>
            </div>
            <div className="flex items-start gap-3 rounded-lg border p-4">
              <Switch id="monitoring-snyk" checked={checkSnyk} onCheckedChange={setCheckSnyk} />
              <div className="flex flex-col gap-1">
                <Label htmlFor="monitoring-snyk">Snyk vulnerability reports</Label>
                <span className="text-xs text-muted-foreground">
                  Open issues per Snyk project with severity, fix version and the Dependabot PR that fixes it.
                </span>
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
              <Field
                label="Snyk project targets"
                hint="Comma-separated, like the Project target filter of the Snyk Issues detail report. Empty = the targets named after each service repository."
              >
                <Input value={snykTargets} placeholder="Acme_Billing_Api, Acme_Billing_Api_Code" onChange={(e) => setSnykTargets(e.target.value)} />
              </Field>
              <Field label="Snyk report link" hint="Linked from the monitoring report so you can open the full Snyk report.">
                <div className="flex items-center gap-2">
                  <Input
                    value={snykReportUrl}
                    placeholder="https://app.snyk.io/org/.../analytics/reports/issues-detail?..."
                    onChange={(e) => setSnykReportUrl(e.target.value)}
                  />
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
                  setSchedule(
                    e.target.value === 'daily'
                      ? { type: 'daily', time: '06:30', weekdays: [1, 2, 3, 4, 5] }
                      : e.target.value === 'interval'
                        ? { type: 'interval', hours: 6 }
                        : { type: 'manual' },
                  )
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
                    onClick={() =>
                      setSchedule({
                        ...schedule,
                        weekdays: schedule.weekdays.includes(i) ? schedule.weekdays.filter((w) => w !== i) : [...schedule.weekdays, i].sort(),
                      })
                    }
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
