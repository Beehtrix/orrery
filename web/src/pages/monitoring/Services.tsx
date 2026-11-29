import { ExternalLinkIcon, PencilIcon, RefreshCwIcon, SearchIcon, ServerIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EmptyState, PageHeader } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { get, put, useLoad } from '../../api';

export interface ServicesConfig {
  services: string[];
  envs: string[];
}

export interface Series {
  start: number;
  intervalMs: number;
  values: (number | null)[];
}

export interface EnvHealth {
  env: string;
  current: { tag: string; pods: number }[];
  versions: { tag: string; firstSeen: number; lastSeen: number }[];
  restarts?: number;
  cpu?: Series;
  cpuRequest?: number;
  cpuLimit?: number;
  memory?: Series;
  memoryRequest?: number;
  memoryLimit?: number;
  errors: number;
  warnings: number;
  logsUrl: string;
}

export interface ServiceHealth {
  service: string;
  envs: EnvHealth[];
  error?: string;
}

export interface ServicesView {
  range: Range;
  from: number;
  to: number;
  historyFrom: number;
  fetchedAt: number;
  items: ServiceHealth[];
  logsError?: string;
}

interface Catalog {
  services: { name: string; envs: { env: string; count: number }[] }[];
  envs: { env: string; services: number }[];
  fetchedAt: number;
}

const RANGES = ['1h', '6h', '1d', '7d'] as const;
export type Range = (typeof RANGES)[number];
const HISTORY_BUCKET_MS = 2 * 3600_000;

function ago(ts: number): string {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (m < 60) {
    return `${m}m ago`;
  }
  const h = Math.round(m / 60);

  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

const cores = (v: number): string => (v >= 1 ? `${v.toFixed(2)} cores` : `${Math.round(v * 1000)}m`);

function bytes(v: number): string {
  const gib = v / 1024 ** 3;

  return gib >= 1 ? `${gib.toFixed(2)} GiB` : `${Math.round(v / 1024 ** 2)} MiB`;
}

function stats(s?: Series): { now?: number; avg?: number; peak?: number; peakAt?: number } {
  const points = (s?.values ?? []).map((v, i) => ({ v, i })).filter((p): p is { v: number; i: number } => p.v !== null);
  if (!s || !points.length) {
    return {};
  }
  const peak = points.reduce((a, b) => (b.v > a.v ? b : a));

  return { now: points[points.length - 1].v, avg: points.reduce((a, p) => a + p.v, 0) / points.length, peak: peak.v, peakAt: s.start + peak.i * s.intervalMs };
}

/** Share of the limit (or the request when there is no limit) the peak reached. */
function pressure(peak: number | undefined, request?: number, limit?: number): { ratio?: number; of?: 'limit' | 'request'; tone: string } {
  const base = limit || request;
  if (peak === undefined || !base) {
    return { tone: 'text-sky-500' };
  }
  const ratio = peak / base;
  const hot = limit ? ratio >= 0.9 : ratio >= 2;
  const warm = limit ? ratio >= 0.75 : ratio >= 1;

  return { ratio, of: limit ? 'limit' : 'request', tone: hot ? 'text-red-500' : warm ? 'text-amber-500' : 'text-emerald-500' };
}

function Sparkline({ series, ceiling, format, tone }: { series?: Series; ceiling?: number; format: (v: number) => string; tone: string }) {
  const [hover, setHover] = useState<number>();
  const values = series?.values ?? [];
  const known = values.filter((v): v is number => v !== null);
  if (!series || !known.length) {
    return <div className="flex h-8 items-center text-[11px] text-muted-foreground">no data</div>;
  }
  const top = Math.max(...known);
  const bottom = Math.min(...known);
  const shown = ceiling !== undefined && ceiling <= top * 1.5 ? ceiling : undefined;
  const max = Math.max(top, shown ?? 0);
  const pad = (max - bottom) * 0.1 || max * 0.1 || 1;
  const [lo, hi] = [Math.max(0, bottom - pad), max + pad];
  const w = 100;
  const h = 32;
  const x = (i: number): number => (values.length > 1 ? (i / (values.length - 1)) * w : w / 2);
  const y = (v: number): number => h - ((v - lo) / (hi - lo)) * h;
  const segments: string[] = [];
  let current = '';
  values.forEach((v, i) => {
    if (v === null) {
      if (current) {
        segments.push(current);
      }
      current = '';
      return;
    }
    current += `${current ? 'L' : 'M'}${x(i).toFixed(2)},${y(v).toFixed(2)}`;
  });
  if (current) {
    segments.push(current);
  }
  const line = segments.join('');
  const hovered = hover !== undefined ? values[hover] : undefined;

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        className={cn('h-8 w-full overflow-visible', tone)}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setHover(Math.round(((e.clientX - box.left) / box.width) * (values.length - 1)));
        }}
        onMouseLeave={() => setHover(undefined)}
      >
        {segments.map((d) => (
          <path key={d} d={`${d}V${h}H${d.slice(1, d.indexOf(','))}Z`} fill="currentColor" fillOpacity={0.12} stroke="none" />
        ))}
        <path d={line} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        {shown !== undefined && (
          <line
            x1={0}
            x2={w}
            y1={y(shown)}
            y2={y(shown)}
            className="text-muted-foreground"
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
        {hover !== undefined && (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={0}
            y2={h}
            className="text-foreground/40"
            stroke="currentColor"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {hover !== undefined && (
        <div className="pointer-events-none absolute -top-5 right-0 rounded bg-popover px-1.5 text-[10px] whitespace-nowrap text-popover-foreground shadow">
          {new Date(series.start + hover * series.intervalMs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} ·{' '}
          {hovered === null || hovered === undefined ? 'no data' : format(hovered)}
        </div>
      )}
    </div>
  );
}

function Metric({
  label,
  series,
  request,
  limit,
  format,
}: {
  label: string;
  series?: Series;
  request?: number;
  limit?: number;
  format: (v: number) => string;
}) {
  const s = stats(series);
  const p = pressure(s.peak, request, limit);

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="font-medium text-muted-foreground">{label}</span>
        <span className="tabular-nums text-muted-foreground">
          {s.now !== undefined && <span className="text-foreground">{format(s.now)}</span>}
          {s.peak !== undefined && (
            <span title={s.peakAt ? `Peak at ${new Date(s.peakAt).toLocaleString()}` : undefined}>
              {' '}
              · peak <span className={p.tone}>{format(s.peak)}</span>
            </span>
          )}
          {(limit || request) && (
            <span title={`Request ${request ? format(request) : 'none'}, limit ${limit ? format(limit) : 'none'}`}>
              {' '}
              / {format((limit || request)!)}{' '}
              {p.ratio !== undefined && (
                <span className={p.tone}>
                  ({Math.round(p.ratio * 100)}% {p.of})
                </span>
              )}
            </span>
          )}
        </span>
      </div>
      <Sparkline series={series} ceiling={limit || request} format={format} tone={p.tone} />
      {s.avg !== undefined && <div className="text-[10px] text-muted-foreground tabular-nums">avg {format(s.avg)}</div>}
    </div>
  );
}

function EnvCell({ e, newest, historyFrom }: { e: EnvHealth; newest?: string; historyFrom: number }) {
  const main = e.current[0];
  const since = main && e.versions.find((v) => v.tag === main.tag);
  const previous = main && e.versions.find((v) => !e.current.some((c) => c.tag === v.tag));
  const pods = e.current.reduce((n, c) => n + c.pods, 0);
  const behind = !!main && !!newest && main.tag !== newest;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span
            className={cn('size-2 shrink-0 rounded-full', pods ? 'bg-emerald-500' : 'bg-muted-foreground/40')}
            title={pods ? `${pods} running` : 'No running containers'}
          />
          <span
            className={cn('truncate font-mono text-base font-semibold tabular-nums', behind && 'text-amber-500')}
            title={behind ? `Behind ${newest}` : undefined}
          >
            {main?.tag ?? 'not running'}
          </span>
          {e.current.length > 1 && (
            <Badge variant="warning" title={e.current.map((c) => `${c.tag}: ${c.pods}`).join(', ')}>
              rolling
            </Badge>
          )}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {pods > 0 && `${pods} pod${pods === 1 ? '' : 's'}`}
          {since && ` · deployed ${since.firstSeen <= historyFrom + HISTORY_BUCKET_MS ? 'over 14d ago' : `~${ago(since.firstSeen)}`}`}
          {previous && (
            <span title={`Last ran ${new Date(previous.lastSeen).toLocaleString()}`}>
              {' '}
              · prev <span className="font-mono">{previous.tag}</span>
            </span>
          )}
        </div>
      </div>
      <Metric label="CPU" series={e.cpu} request={e.cpuRequest} limit={e.cpuLimit} format={cores} />
      <Metric label="Memory" series={e.memory} request={e.memoryRequest} limit={e.memoryLimit} format={bytes} />
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <Badge variant={e.restarts ? 'warning' : 'secondary'} title="Restarts of the running containers">
          {e.restarts ?? 0} restarts
        </Badge>
        <Badge variant={e.errors ? 'destructive' : 'secondary'}>{e.errors} errors</Badge>
        <Badge variant={e.warnings ? 'warning' : 'secondary'}>{e.warnings} warnings</Badge>
        {e.logsUrl && (
          <a href={e.logsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
            logs <ExternalLinkIcon className="size-3" />
          </a>
        )}
      </div>
    </div>
  );
}

function newestTag(tags: string[]): string | undefined {
  const parse = (t: string): number[] => (t.match(/\d+/g) ?? []).map(Number);

  return [...tags].sort((a, b) => {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] ?? 0) !== (y[i] ?? 0)) {
        return (y[i] ?? 0) - (x[i] ?? 0);
      }
    }
    return 0;
  })[0];
}

function Picker({ open, initial, onClose, onSaved }: { open: boolean; initial?: ServicesConfig; onClose: () => void; onSaved: (c: ServicesConfig) => void }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [services, setServices] = useState<string[]>(initial?.services ?? []);
  const [envs, setEnvs] = useState<string[]>(initial?.envs ?? []);
  const [search, setSearch] = useState('');

  const load = (refresh: boolean): void => {
    setLoading(true);
    setError(undefined);
    get<Catalog>(`/api/monitoring/catalog${refresh ? '?refresh=1' : ''}`)
      .then(setCatalog)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    if (open) {
      setServices(initial?.services ?? []);
      setEnvs(initial?.envs ?? []);
      if (!catalog) {
        load(false);
      }
    }
  }, [open]);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = (catalog?.services ?? []).filter((s) => !q || s.name.toLowerCase().includes(q));
    return [...all.filter((s) => services.includes(s.name)), ...all.filter((s) => !services.includes(s.name))];
  }, [catalog, search, services]);
  const envList = [...envs, ...(catalog?.envs ?? []).map((e) => e.env).filter((e) => !envs.includes(e) && e !== '(none)')];
  const toggle = (values: string[], set: (v: string[]) => void, value: string): void =>
    set(values.includes(value) ? values.filter((v) => v !== value) : [...values, value]);
  const save = (): void => {
    put<ServicesConfig>('/api/monitoring/services/config', { services, envs })
      .then(onSaved)
      .catch((e: Error) => setError(e.message));
  };
  const row = 'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent';

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Services to show</DialogTitle>
          <DialogDescription>
            Services and environments that logged in Datadog in the last 7 days. Metrics match the Kubernetes container named after the service.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {loading && !catalog && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Loading from Datadog...
          </div>
        )}
        {catalog && (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{services.length} services selected</span>
                <Button variant="ghost" size="xs" onClick={() => setServices([])}>
                  Clear
                </Button>
              </div>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input className="pl-9" placeholder="Search services..." value={search} onChange={(e) => setSearch(e.target.value)} />
              </div>
              <div className="flex max-h-[360px] flex-col gap-px overflow-auto">
                {list.map((s) => (
                  <label key={s.name} className={cn(row, services.includes(s.name) && 'bg-accent/60')}>
                    <Checkbox checked={services.includes(s.name)} onCheckedChange={() => toggle(services, setServices, s.name)} />
                    <span className="min-w-0 flex-1 truncate">{s.name}</span>
                    <span className="text-[11px] text-muted-foreground">{s.envs.map((e) => e.env).join(', ')}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <div className="text-xs text-muted-foreground">{envs.length} environments selected, shown in this order</div>
              <div className="flex max-h-[400px] flex-col gap-px overflow-auto">
                {envList.map((env) => (
                  <label key={env} className={cn(row, envs.includes(env) && 'bg-accent/60')}>
                    <Checkbox checked={envs.includes(env)} onCheckedChange={() => toggle(envs, setEnvs, env)} />
                    <span className="min-w-0 flex-1 truncate">{env}</span>
                    {envs.includes(env) && <span className="text-[11px] text-muted-foreground">#{envs.indexOf(env) + 1}</span>}
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
        <DialogFooter className="items-center">
          <Button variant="ghost" className="mr-auto" disabled={loading} onClick={() => load(true)}>
            {loading ? <Spinner /> : <RefreshCwIcon />} Reload from Datadog
          </Button>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!services.length || !envs.length} onClick={save}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One view of the picked services: running versions first, then CPU, memory, pods and log errors per environment. */
export function ServicesPage() {
  const cfg = useLoad<{ config: ServicesConfig | null; suggested: ServicesConfig | null }>('/api/monitoring/services/config');
  const [range, setRange] = useState<Range>('1d');
  const [view, setView] = useState<ServicesView>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const config = cfg.data?.config ?? undefined;

  const load = (refresh: boolean): void => {
    setLoading(true);
    get<ServicesView>(`/api/monitoring/services?range=${range}${refresh ? '&refresh=1' : ''}`)
      .then((v) => {
        setView(v);
        setError(undefined);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => {
    if (config) {
      load(false);
    }
  }, [config, range]);

  const envs = config?.envs ?? [];

  return (
    <div className="page flex flex-col gap-5">
      <PageHeader
        title="Services"
        description="Running versions, CPU, memory and log errors of the services you picked, from Datadog."
        actions={
          <>
            <div className="flex rounded-md border p-0.5">
              {RANGES.map((r) => (
                <Button key={r} variant={r === range ? 'secondary' : 'ghost'} size="xs" onClick={() => setRange(r)}>
                  {r}
                </Button>
              ))}
            </div>
            <Button variant="outline" disabled={loading || !config} onClick={() => load(true)}>
              {loading ? <Spinner /> : <RefreshCwIcon />} Refresh
            </Button>
            <Button variant="outline" onClick={() => setEditing(true)}>
              <PencilIcon /> Edit services
            </Button>
          </>
        }
      />
      {(error || cfg.error) && (
        <Alert variant="destructive">
          <AlertDescription>{error ?? cfg.error}</AlertDescription>
        </Alert>
      )}
      {view?.logsError && (
        <Alert variant="warning">
          <AlertDescription>Log counts unavailable: {view.logsError}</AlertDescription>
        </Alert>
      )}
      {cfg.data && !config && (
        <EmptyState
          icon={<ServerIcon />}
          title="No services picked yet"
          description="Pick the services and environments to watch. The list comes from Datadog."
          action={<Button onClick={() => setEditing(true)}>Pick services</Button>}
        />
      )}
      {config && !view && !error && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> Loading {config.services.length} services from Datadog...
        </div>
      )}
      {view && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <div className="grid min-w-fit" style={{ gridTemplateColumns: `minmax(10rem, 14rem) repeat(${envs.length}, minmax(17rem, 1fr))` }}>
            <div className="sticky top-0 z-10 border-b bg-muted/60 px-3 py-2 text-xs font-medium text-muted-foreground backdrop-blur">Service</div>
            {envs.map((env) => (
              <div
                key={env}
                className="sticky top-0 z-10 border-b border-l bg-muted/60 px-3 py-2 text-xs font-medium tracking-wide text-muted-foreground uppercase backdrop-blur"
              >
                {env}
              </div>
            ))}
            {view.items.map((s) => {
              const newest = newestTag(s.envs.flatMap((e) => e.current.map((c) => c.tag)));
              return (
                <div key={s.service} className="contents">
                  <div className="flex flex-col gap-1 border-b px-3 py-3">
                    <span className="font-medium break-all">{s.service}</span>
                    {s.error && <span className="text-[11px] text-destructive">{s.error}</span>}
                  </div>
                  {envs.map((env) => {
                    const e = s.envs.find((x) => x.env === env);
                    return (
                      <div key={env} className="border-b border-l px-3 py-3">
                        {e && <EnvCell e={e} newest={newest} historyFrom={view.historyFrom} />}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {view && (
        <p className="text-[11px] text-muted-foreground">
          Loaded {ago(view.fetchedAt)} for the last {view.range}. Versions are the image tags of the running containers; deploy times come from the last 14 days
          in 2-hour steps. Peaks are colored against the limit (or the request when no limit is set); the dashed line marks it when it is close. Charts scale to
          their own range.
        </p>
      )}
      <Picker
        open={editing}
        initial={config ?? cfg.data?.suggested ?? undefined}
        onClose={() => setEditing(false)}
        onSaved={(c) => {
          setEditing(false);
          cfg.setData({ config: c, suggested: cfg.data?.suggested ?? null });
        }}
      />
    </div>
  );
}
