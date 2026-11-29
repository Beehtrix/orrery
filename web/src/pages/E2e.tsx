import {
  ClipboardListIcon,
  CopyIcon,
  DownloadIcon,
  FlaskConicalIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  ServerCogIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, PageHeader } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn, itemRef } from '@/lib/utils';
import { del, download, get, post, timeAgo, useEvents, useLoad } from '../api';
import { Designer } from './e2e/Designer';
import { EnvironmentsPanel } from './e2e/Environments';
import {
  type E2eEnvironment,
  type E2eRun,
  type E2eTest,
  EMPTY_HTTP,
  newId,
  RUN_STATUS,
  type RunSummary,
  type Step,
  type TestSummary,
  TYPE_STYLE,
  type WorkItemHandoff,
  duration,
  PALETTE,
} from './e2e/model';
import { RunView } from './e2e/RunView';

const ENV_KEY = 'e2e.environment';
/** WorkItems page hands the item over here, so the title and link are known without a lookup. */
export const WORK_ITEM_HANDOFF = 'e2e.workItem';

interface Template {
  id: string;
  name: string;
  description: string;
  icon: ReactNode;
  steps: () => Omit<Step, 'id'>[];
}

const a = (path: string, op: Step['assertions'][number]['op'], expected?: string): Step['assertions'][number] => ({ id: newId(), path, op, expected });

const TEMPLATES: Template[] = [
  { id: 'blank', name: 'Blank', description: 'Start from an empty canvas.', icon: <PlusIcon />, steps: () => [] },
  {
    id: 'api',
    name: 'API lifecycle',
    description: 'Create a resource, read it back, check it, delete it (cleanup).',
    icon: <ServerCogIcon />,
    steps: () => [
      {
        type: 'http',
        title: 'Create',
        config: { ...EMPTY_HTTP, method: 'POST', url: '{{baseUrl}}/api/items', body: { mode: 'json', text: '{\n  "name": "e2e-{{$randomString}}"\n}' } },
        assertions: [a('status', 'eq', '201')],
        extract: [{ id: newId(), name: 'itemId', path: 'body.id' }],
      },
      {
        type: 'http',
        title: 'Read it back',
        config: { ...EMPTY_HTTP, url: '{{baseUrl}}/api/items/{{itemId}}' },
        assertions: [a('status', 'eq', '200'), a('body.id', 'eq', '{{itemId}}')],
        extract: [],
      },
      {
        type: 'http',
        title: 'Delete (cleanup)',
        config: { ...EMPTY_HTTP, method: 'DELETE', url: '{{baseUrl}}/api/items/{{itemId}}' },
        assertions: [a('status', 'lt', '300')],
        extract: [],
        alwaysRun: true,
      },
    ],
  },
  {
    id: 'ui',
    name: 'User journey in the browser',
    description: 'Sign in (you, in the live browser, once per environment), open a page and check what it shows.',
    icon: <GlobeIcon />,
    steps: () => [
      { type: 'browser', title: 'Sign in', config: { action: 'login', url: '{{baseUrl}}/' }, assertions: [], extract: [] },
      { type: 'browser', title: 'Open the page', config: { action: 'navigate', url: '{{baseUrl}}/' }, assertions: [], extract: [] },
      { type: 'browser', title: 'Page shows', config: { action: 'read', selector: 'h1' }, assertions: [a('visible', 'eq', 'true')], extract: [] },
    ],
  },
  {
    id: 'message',
    name: 'Across services',
    description: 'Call an API, expect the message it publishes, then check the database of the consumer.',
    icon: <FlaskConicalIcon />,
    steps: () => [
      {
        type: 'http',
        title: 'Trigger',
        config: { ...EMPTY_HTTP, method: 'POST', url: '{{baseUrl}}/api/orders', body: { mode: 'json', text: '{\n  "reference": "e2e-{{$randomString}}"\n}' } },
        assertions: [a('status', 'lt', '300')],
        extract: [{ id: newId(), name: 'orderId', path: 'body.id' }],
      },
      {
        type: 'rabbit-expect',
        title: 'Event is published',
        config: { connectionId: '', vhost: '/', queue: '', where: [a('body.orderId', 'eq', '{{orderId}}')] },
        assertions: [],
        extract: [],
        timeoutSec: 60,
      },
      {
        type: 'mcp',
        title: 'Consumer stored it',
        config: { server: '', tool: 'query', args: '{\n  "sql": "SELECT * FROM orders WHERE id = \'{{orderId}}\'"\n}' },
        assertions: [a('isError', 'eq', 'false'), a('json.rowCount', 'eq', '1')],
        extract: [],
        retry: { attempts: 10, intervalSec: 3 },
      },
    ],
  },
];

function NewTestDialog({
  open,
  onClose,
  workItem,
  navigate,
}: {
  open: boolean;
  onClose: () => void;
  workItem?: WorkItemHandoff;
  navigate: (p: string) => void;
}) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('blank');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (open) {
      setName(workItem ? `${itemRef(workItem)} ${workItem.title ?? ''}`.trim() : '');
      setTemplate('blank');
      setError(undefined);
    }
  }, [open, workItem]);
  const create = async (): Promise<void> => {
    setBusy(true);
    try {
      const t = TEMPLATES.find((x) => x.id === template)!;
      const created = await post<E2eTest>('/api/e2e/tests', {
        name: name.trim() || 'Untitled test',
        workItem: workItem && { id: workItem.id, title: workItem.title, url: workItem.url },
        story: workItem?.story,
        steps: t.steps().map((s) => ({ ...s, id: newId() })),
      });
      navigate(`/e2e/tests/${created.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <DialogHeader>
            <DialogTitle>New end-to-end test</DialogTitle>
            <DialogDescription>
              {workItem
                ? `Linked to ${itemRef(workItem)}${workItem.story ? ` and its story ${itemRef(workItem.story)}` : ''}; its runs can be posted on the work item.`
                : 'Design the flow next: steps, checks and evidence.'}
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Customer places an order and gets billed"
            aria-label="Test name"
          />
          <div className="grid grid-cols-2 gap-2">
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                data-slot="e2e-button"
                type="button"
                onClick={() => setTemplate(t.id)}
                className={cn(
                  'flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-left hover:bg-muted/50',
                  template === t.id && 'border-primary bg-primary/5',
                )}
              >
                <span className="mt-0.5 text-primary [&_svg]:size-4">{t.icon}</span>
                <span className="flex flex-col">
                  <span className="text-sm font-medium">{t.name}</span>
                  <span className="text-xs text-muted-foreground">{t.description}</span>
                </span>
              </button>
            ))}
          </div>
          {error && <div className="text-sm text-destructive">{error}</div>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? <Spinner /> : <PlusIcon />} Create and design
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StepTypeIcons({ types }: { types: Step['type'][] }) {
  return (
    <span className="flex gap-0.5">
      {types.map((t) => {
        const Icon = PALETTE.find((p) => p.type === t)!.icon;

        return (
          <span key={t} title={TYPE_STYLE[t].label} className={cn('flex size-5 items-center justify-center rounded [&_svg]:size-3', TYPE_STYLE[t].color)}>
            <Icon />
          </span>
        );
      })}
    </span>
  );
}

function TestsTab({ navigate, workItem, envId }: { navigate: (p: string) => void; workItem?: WorkItemHandoff; envId: string }) {
  const tests = useLoad<TestSummary[]>(`/api/e2e/tests${workItem ? `?workItem=${workItem.id}` : ''}`);
  useEvents('e2e.run', () => tests.reload());
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const fileRef = useRef<HTMLInputElement>(null);
  const shown = useMemo(
    () =>
      (tests.data ?? []).filter(
        (t) => !q.trim() || `${t.name} ${t.description} ${t.tags.join(' ')} ${t.workItem?.id ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()),
      ),
    [tests.data, q],
  );
  const runMany = async (ids: string[]): Promise<void> => {
    setError(undefined);
    try {
      const started = await Promise.all(ids.map((id) => post<E2eRun>(`/api/e2e/tests/${id}/run`, { envId })));
      setPicked(new Set());
      if (started.length === 1) {
        navigate(`/e2e/runs/${started[0].id}`);
      } else {
        setInfo(`${started.length} runs started.`);
        tests.reload();
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const importFile = async (file: File): Promise<void> => {
    setError(undefined);
    try {
      const created = await post<E2eTest>('/api/e2e/tests/import', JSON.parse(await file.text()));
      navigate(`/e2e/tests/${created.id}`);
    } catch (e) {
      setError(e instanceof SyntaxError ? 'The file is not JSON' : (e as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-72">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tests, tags, work items" className="h-9 pl-8" />
        </div>
        {picked.size > 0 && (
          <Button size="sm" onClick={() => void runMany([...picked])}>
            <PlayIcon /> Run {picked.size} selected
          </Button>
        )}
        <div className="ml-auto flex gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])}
          />
          <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} title="Import a test exported from Orrery">
            <UploadIcon /> Import
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <PlusIcon /> New test{workItem ? ` for ${itemRef(workItem)}` : ''}
          </Button>
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {info && (
        <Alert variant="info">
          <AlertDescription>{info}</AlertDescription>
        </Alert>
      )}
      {tests.loading && !tests.data && <Spinner />}
      {tests.data && shown.length === 0 && (
        <EmptyState
          icon={<FlaskConicalIcon />}
          title={tests.data.length ? 'No test matches' : workItem ? `No test for ${itemRef(workItem)} yet` : 'No end-to-end test yet'}
          description="Design a flow that calls APIs, drives a browser, queries databases and expects messages across your services, then run it on local, dev or staging and export the evidence."
          action={
            <Button onClick={() => setCreating(true)}>
              <PlusIcon /> New test
            </Button>
          }
        />
      )}
      {shown.length > 0 && (
        <div className="rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox
                    aria-label="Select all"
                    checked={shown.every((t) => picked.has(t.id)) ? true : picked.size ? 'indeterminate' : false}
                    onCheckedChange={(on) => setPicked(new Set(on ? shown.map((t) => t.id) : []))}
                  />
                </TableHead>
                <TableHead>Test</TableHead>
                <TableHead>Steps</TableHead>
                <TableHead>Work item</TableHead>
                <TableHead>Last run</TableHead>
                <TableHead className="w-28" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((t) => (
                <TableRow key={t.id} className="cursor-pointer" onClick={() => navigate(`/e2e/tests/${t.id}`)}>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      aria-label={`Select ${t.name}`}
                      checked={picked.has(t.id)}
                      onCheckedChange={(on) => {
                        const next = new Set(picked);
                        if (on) {
                          next.add(t.id);
                        } else {
                          next.delete(t.id);
                        }
                        setPicked(next);
                      }}
                    />
                  </TableCell>
                  <TableCell className="max-w-md">
                    <div className="flex flex-col">
                      <span className="truncate font-medium">{t.name}</span>
                      <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                        {t.tags.map((tag) => (
                          <Badge key={tag} variant="secondary" className="px-1.5 py-0 text-[10px]">
                            {tag}
                          </Badge>
                        ))}
                        <span className="truncate">{t.description || `Edited ${timeAgo(t.updatedAt)}`}</span>
                      </span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="text-sm tabular-nums">{t.stepCount}</span>
                      <StepTypeIcons types={t.stepTypes} />
                    </div>
                  </TableCell>
                  <TableCell>
                    {t.workItem ? (
                      <a
                        href={t.workItem.url ?? '#'}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="font-mono text-xs"
                        title={t.workItem.title}
                      >
                        {itemRef(t.workItem)}
                      </a>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                    {t.story && <span className="block text-[11px] text-muted-foreground">story {itemRef(t.story)}</span>}
                  </TableCell>
                  <TableCell>
                    {t.lastRun ? (
                      <button
                        data-slot="e2e-button"
                        type="button"
                        className="flex cursor-pointer items-center gap-2 text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(`/e2e/runs/${t.lastRun!.id}`);
                        }}
                      >
                        <Badge variant={RUN_STATUS[t.lastRun.status].variant}>{RUN_STATUS[t.lastRun.status].label}</Badge>
                        <span className="text-muted-foreground">
                          {t.lastRun.envName} · {timeAgo(t.lastRun.at)}
                        </span>
                      </button>
                    ) : (
                      <span className="text-xs text-muted-foreground">Never run</span>
                    )}
                  </TableCell>
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-end gap-1">
                      <Button variant="outline" size="xs" onClick={() => void runMany([t.id])} disabled={!t.stepCount} title="Run on the selected environment">
                        <PlayIcon /> Run
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" className="size-7" aria-label={`More for ${t.name}`}>
                            <MoreHorizontalIcon />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => void post<E2eTest>(`/api/e2e/tests/${t.id}/duplicate`).then(() => tests.reload())}>
                            <CopyIcon /> Duplicate
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => void download(`/api/e2e/tests/${t.id}/definition`, `${t.name}.e2e.json`)}>
                            <DownloadIcon /> Export definition
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => navigate(`/e2e/runs?test=${t.id}`)}>
                            <ClipboardListIcon /> Runs
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => {
                              if (confirm(`Delete "${t.name}" and all its runs?`)) {
                                void del(`/api/e2e/tests/${t.id}`)
                                  .then(() => tests.reload())
                                  .catch((e: Error) => setError(e.message));
                              }
                            }}
                          >
                            <Trash2Icon /> Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <NewTestDialog open={creating} onClose={() => setCreating(false)} workItem={workItem} navigate={navigate} />
    </div>
  );
}

function RunsTab({ navigate, testId, workItemId }: { navigate: (p: string) => void; testId?: string; workItemId?: number }) {
  const qs = testId ? `testId=${testId}` : workItemId ? `workItem=${workItemId}` : '';
  const runs = useLoad<RunSummary[]>(`/api/e2e/runs?limit=200&${qs}`);
  useEvents('e2e.run', () => runs.reload());
  const [status, setStatus] = useState('');
  const shown = (runs.data ?? []).filter((r) => !status || r.status === status);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <NativeSelect size="sm" value={status} onChange={(e) => setStatus(e.target.value)} className="w-44" aria-label="Status">
          <option value="">All statuses</option>
          {Object.entries(RUN_STATUS).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </NativeSelect>
        {testId && (
          <Button variant="ghost" size="sm" onClick={() => navigate('/e2e/runs')}>
            Show the runs of every test
          </Button>
        )}
      </div>
      {runs.data && shown.length === 0 && (
        <EmptyState icon={<ClipboardListIcon />} title="No run" description="Runs appear here with their evidence once a test has run." />
      )}
      {shown.length > 0 && (
        <div className="rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead>Test</TableHead>
                <TableHead>Environment</TableHead>
                <TableHead>Steps</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Work item</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((r) => (
                <TableRow key={r.id} className="cursor-pointer" onClick={() => navigate(`/e2e/runs/${r.id}`)}>
                  <TableCell>
                    <Badge variant={RUN_STATUS[r.status].variant}>
                      {(r.status === 'running' || r.status === 'waiting') && <Spinner className="size-3" />}
                      {RUN_STATUS[r.status].label}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-medium">
                    {r.testName}
                    {r.trigger === 'partial' && <span className="ml-2 text-xs font-normal text-muted-foreground">partial</span>}
                  </TableCell>
                  <TableCell>{r.envName}</TableCell>
                  <TableCell className="tabular-nums">
                    <span className="text-emerald-600 dark:text-emerald-400">{r.passed}</span>
                    {r.failed > 0 && <span className="text-destructive"> / {r.failed} failed</span>}
                    <span className="text-muted-foreground"> of {r.total}</span>
                  </TableCell>
                  <TableCell className="text-muted-foreground" title={new Date(r.createdAt).toLocaleString()}>
                    {timeAgo(r.createdAt)}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{r.endedAt ? duration(r.endedAt - r.createdAt) : ''}</TableCell>
                  <TableCell>
                    {r.workItem ? <span className="font-mono text-xs">{itemRef(r.workItem)}</span> : <span className="text-xs text-muted-foreground">-</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function useWorkItem(id?: number): WorkItemHandoff | undefined {
  const [item, setItem] = useState<WorkItemHandoff>();
  useEffect(() => {
    if (!id) {
      setItem(undefined);
      return;
    }
    try {
      const handed = JSON.parse(sessionStorage.getItem(WORK_ITEM_HANDOFF) ?? 'null') as WorkItemHandoff | null;
      if (handed?.id === id) {
        setItem(handed);
        return;
      }
    } catch {
      // A broken handover is looked up instead.
    }
    setItem({ id });
    void get<{ items: { id: number; title: string }[] }>(`/api/workitems/search?q=${id}`)
      .then((r) => {
        const hit = r.items.find((w) => w.id === id);
        if (hit) {
          setItem({ id, title: hit.title });
        }
      })
      .catch(() => undefined);
  }, [id]);

  return item;
}

/** End-to-end tests: `/e2e`, `/e2e/runs`, `/e2e/environments`, `/e2e/tests/<id>`, `/e2e/runs/<id>`, `/e2e/workitem/<id>`. */
export function E2ePage({ path, navigate }: { path: string; navigate: (p: string) => void }) {
  const url = new URL(path, 'http://app.local');
  const [, , sub, id] = url.pathname.split('/');
  const envs = useLoad<E2eEnvironment[]>('/api/e2e/environments');
  const [envId, setEnvId] = useState(() => localStorage.getItem(ENV_KEY) ?? 'local');
  useEffect(() => localStorage.setItem(ENV_KEY, envId), [envId]);
  useEffect(() => {
    if (envs.data?.length && !envs.data.some((e) => e.id === envId)) {
      setEnvId(envs.data[0].id);
    }
  }, [envs.data, envId]);
  const workItemId = sub === 'workitem' ? Number(id) : undefined;
  const workItem = useWorkItem(workItemId && Number.isInteger(workItemId) ? workItemId : undefined);

  if (sub === 'tests' && id) {
    return <Designer key={id} testId={id} navigate={navigate} />;
  }
  if (sub === 'runs' && id) {
    return <RunView key={id} runId={id} navigate={navigate} />;
  }
  const tab = sub === 'runs' ? 'runs' : sub === 'environments' ? 'environments' : 'tests';

  return (
    <div className="page">
      <PageHeader
        title={workItem ? `End-to-end tests of ${itemRef(workItem)}` : 'End-to-end tests'}
        description={
          workItem?.title ??
          'Design flows that travel through your applications and infrastructure: APIs, browser journeys, databases, message queues and manual checks. Every run keeps inputs, outputs and screenshots as evidence.'
        }
        actions={
          tab !== 'environments' && (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Run on
              <NativeSelect size="sm" value={envId} onChange={(e) => setEnvId(e.target.value)} className="w-40" aria-label="Environment">
                {envs.data?.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )
        }
      />
      {workItem ? (
        <Button variant="link" size="xs" className="-mt-3 w-fit px-0" onClick={() => navigate('/e2e')}>
          Show every test
        </Button>
      ) : (
        <Tabs value={tab} onValueChange={(v) => navigate(v === 'tests' ? '/e2e' : `/e2e/${v}`)}>
          <TabsList>
            <TabsTrigger value="tests">Tests</TabsTrigger>
            <TabsTrigger value="runs">Runs</TabsTrigger>
            <TabsTrigger value="environments">Environments</TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      {tab === 'tests' && <TestsTab navigate={navigate} workItem={workItem} envId={envId} />}
      {tab === 'runs' && <RunsTab navigate={navigate} testId={url.searchParams.get('test') ?? undefined} />}
      {tab === 'environments' && <EnvironmentsPanel />}
      {workItem && (
        <div className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Runs</h2>
          <RunsTab navigate={navigate} workItemId={workItem.id} />
        </div>
      )}
    </div>
  );
}
