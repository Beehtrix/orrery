import { CopyIcon, EraserIcon, EyeIcon, PencilIcon, PlayIcon, PlusIcon, RabbitIcon, SendIcon, SquareIcon, Trash2Icon, XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, Field, PageHeader } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { del, get, post, put, useEvents, useLoad } from '../api';
import type { RabbitConnection, RabbitExchange, RabbitMessage, RabbitQueue, RabbitState, RabbitTapStatus } from '../types';

const base = (id: string): string => `/api/rabbitmq/connections/${id}`;
const MAX_CLIENT_MESSAGES = 5000;

const STATE_VARIANT: Record<RabbitState, BadgeVariant> = { stopped: 'secondary', starting: 'warning', running: 'success', failed: 'destructive' };
const TAP_VARIANT: Record<RabbitTapStatus, BadgeVariant> = { stopped: 'secondary', connecting: 'warning', listening: 'success', error: 'destructive' };

const FORWARD_EXAMPLE = `az aks get-credentials -g my-rg -n my-aks --overwrite-existing
kubelogin convert-kubeconfig -l azurecli
kubectl port-forward -n rabbitmq svc/rabbitmq 15672:15672 5672:5672`;

const BLANK: Partial<RabbitConnection> & { password?: string } = {
  name: '',
  host: '127.0.0.1',
  mgmtPort: 15672,
  amqpPort: 5672,
  username: 'guest',
  password: '',
  tls: false,
  forward: { enabled: false, commands: '' },
};

function Editor({ initial, onDone }: { initial: Partial<RabbitConnection> & { password?: string; passwordSet?: boolean }; onDone: () => void }) {
  const [c, setC] = useState(initial);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<RabbitConnection> & { password?: string }): void => setC({ ...c, ...patch });
  const forward = c.forward ?? { enabled: false, commands: '' };
  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      if (c.id) {
        await put(base(c.id), c);
      } else {
        await post('/api/rabbitmq/connections', c);
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>{c.id ? `Edit ${initial.name ?? ''}` : 'New RabbitMQ connection'}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={c.name ?? ''} placeholder="Staging" onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="Host" hint="Use 127.0.0.1 when the port-forward below opens the tunnel.">
            <Input className="font-mono" value={c.host ?? ''} onChange={(e) => set({ host: e.target.value })} />
          </Field>
          <Field label="Management port (HTTP API)">
            <Input type="number" min={1} max={65535} value={c.mgmtPort ?? ''} onChange={(e) => set({ mgmtPort: Number(e.target.value) })} />
          </Field>
          <Field label="AMQP port (live messages)">
            <Input type="number" min={1} max={65535} value={c.amqpPort ?? ''} onChange={(e) => set({ amqpPort: Number(e.target.value) })} />
          </Field>
          <Field label="Username">
            <Input value={c.username ?? ''} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
          </Field>
          <Field label="Password" hint={c.passwordSet ? 'A password is stored. Leave empty to keep it.' : undefined}>
            <Input type="password" value={c.password ?? ''} autoComplete="new-password" onChange={(e) => set({ password: e.target.value })} />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={!!c.tls} onCheckedChange={(tls) => set({ tls })} /> TLS (https / amqps)
        </label>
        <div className="flex flex-col gap-3 rounded-lg border p-4">
          <label className="flex items-center gap-2 text-sm font-medium">
            <Switch checked={forward.enabled} onCheckedChange={(enabled) => set({ forward: { ...forward, enabled } })} /> Needs a port-forward
          </label>
          {forward.enabled && (
            <Field
              label="Commands"
              hint="Run with bash when you press Start, in order. The last one must stay in the foreground (kubectl port-forward). It is stopped on Stop. az, kubectl and kubelogin are installed in the container; sign in to Azure in Sign-ins first."
            >
              <Textarea
                rows={6}
                className="font-mono text-xs"
                placeholder={FORWARD_EXAMPLE}
                value={forward.commands}
                onChange={(e) => set({ forward: { ...forward, commands: e.target.value } })}
              />
            </Field>
          )}
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button onClick={() => void save()} disabled={saving}>
          Save
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}

function LogPanel({ id }: { id: string }) {
  const logs = useLoad<{ lines: string[] }>(`${base(id)}/logs`);
  const [live, setLive] = useState<string[]>([]);
  useEffect(() => setLive([]), [id, logs.data]);
  useEvents('rabbitmq.log', (e) => {
    const d = e.data as { id: string; line: string };
    if (d.id === id) {
      setLive((l) => [...l, d.line].slice(-300));
    }
  });
  const lines = [...(logs.data?.lines ?? []), ...live];
  if (lines.length === 0) {
    return null;
  }
  return <pre className="max-h-60 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap">{lines.join('\n')}</pre>;
}

const fmtTime = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour12: false }) + '.' + String(ts % 1000).padStart(3, '0');

function copy(text: string): void {
  void navigator.clipboard.writeText(text);
}

function TapView({ conn, vhost, queue, onSend }: { conn: RabbitConnection; vhost: string; queue: string; onSend: (m: RabbitMessage) => void }) {
  const key = `${conn.id}|${vhost}|${queue}`;
  const [status, setStatus] = useState<RabbitTapStatus>('stopped');
  const [text, setText] = useState('Not listening');
  const [messages, setMessages] = useState<RabbitMessage[]>([]);
  const [selected, setSelected] = useState<number>();
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string>();
  const q = `vhost=${encodeURIComponent(vhost)}&queue=${encodeURIComponent(queue)}`;

  const load = (): void => {
    get<{ status: RabbitTapStatus; text: string; messages: RabbitMessage[] }>(`${base(conn.id)}/tap?${q}`)
      .then((s) => {
        setStatus(s.status);
        setText(s.text);
        setMessages((prev) => merge(s.messages, prev));
      })
      .catch((e: Error) => setError(e.message));
  };
  useEffect(() => {
    setMessages([]);
    setSelected(undefined);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEvents('rabbitmq.tap', (e) => {
    const d = e.data as { key: string; status: RabbitTapStatus; text: string; reset?: boolean };
    if (d.key !== key) {
      return;
    }
    setStatus(d.status);
    setText(d.text);
    if (d.reset) {
      setMessages([]);
      setSelected(undefined);
      load();
    }
  });
  useEvents('rabbitmq.messages', (e) => {
    const d = e.data as { key: string; entries: RabbitMessage[] };
    if (d.key === key) {
      setMessages((prev) => merge(prev, d.entries));
    }
  });

  const act = async (action: 'start' | 'stop' | 'clear'): Promise<void> => {
    setError(undefined);
    try {
      await post(`${base(conn.id)}/tap/${action}`, { vhost, queue });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = needle ? messages.filter((m) => `${m.routingKey} ${m.exchange} ${m.payload}`.toLowerCase().includes(needle)) : messages;
    return [...list].reverse();
  }, [messages, filter]);
  const current = messages.find((m) => m.id === selected);
  const listening = status === 'listening' || status === 'connecting';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-medium">{queue}</span>
        <Badge variant={TAP_VARIANT[status]}>{status}</Badge>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Input className="h-8 w-56" placeholder="Filter messages" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {listening ? (
            <Button size="sm" variant="outline" onClick={() => void act('stop')}>
              <SquareIcon /> Stop listening
            </Button>
          ) : (
            <Button size="sm" onClick={() => void act('start')}>
              <PlayIcon /> Listen
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void act('clear')} disabled={messages.length === 0}>
            <EraserIcon /> Clear
          </Button>
        </div>
      </div>
      <p className="whitespace-pre-wrap text-xs text-muted-foreground">
        {text} - {messages.length} message(s). Listening shows the messages already in the queue (read and put back, the broker flags them redelivered) and then
        every new one through a temporary auto-delete queue. Nothing is acknowledged or consumed.
      </p>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="max-h-[32rem] overflow-auto rounded-lg border">
          <Table className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Routing key</TableHead>
                <TableHead>Exchange</TableHead>
                <TableHead className="text-right">Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((m) => (
                <TableRow key={m.id} data-state={m.id === selected ? 'selected' : undefined} className="cursor-pointer" onClick={() => setSelected(m.id)}>
                  <TableCell className="whitespace-nowrap font-mono">{fmtTime(m.timestamp)}</TableCell>
                  <TableCell className="max-w-48 truncate font-mono">{m.routingKey}</TableCell>
                  <TableCell className="max-w-32 truncate font-mono">{m.exchange || '(default)'}</TableCell>
                  <TableCell className="text-right">{m.size} B</TableCell>
                </TableRow>
              ))}
              {shown.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                    {messages.length === 0
                      ? listening
                        ? 'Waiting for messages...'
                        : 'Press Listen to read the existing messages and follow new ones.'
                      : 'No message matches the filter.'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="flex min-h-40 flex-col gap-2 rounded-lg border p-3">
          {current ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant="info">{current.format}</Badge>
                {current.redelivered && <Badge variant="warning">redelivered</Badge>}
                <span className="font-mono text-muted-foreground">{current.routingKey}</span>
                <div className="ml-auto flex items-center gap-1">
                  <Button size="xs" variant="ghost" onClick={() => onSend(current)}>
                    <SendIcon /> Send to Publisher tool
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => copy(current.payload)}>
                    <CopyIcon /> Copy payload
                  </Button>
                </div>
              </div>
              <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
                {current.payload || '(empty)'}
              </pre>
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">Headers and properties</summary>
                <pre className="mt-2 max-h-60 overflow-auto rounded-md bg-muted p-3 font-mono whitespace-pre-wrap break-all">
                  {JSON.stringify({ properties: current.properties, headers: current.headers }, null, 2)}
                </pre>
              </details>
            </>
          ) : (
            <div className="m-auto text-sm text-muted-foreground">Select a message.</div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Merges by id (the server restarts numbering when a tap restarts) and keeps the newest messages. */
function merge(a: RabbitMessage[], b: RabbitMessage[]): RabbitMessage[] {
  const byId = new Map<number, RabbitMessage>();
  [...a, ...b].forEach((m) => byId.set(m.id, m));
  return [...byId.values()].sort((x, y) => x.id - y.id).slice(-MAX_CLIENT_MESSAGES);
}

interface PublishInit {
  exchange?: string;
  routingKey?: string;
  contentType?: string;
  headers?: string;
  payload?: string;
}

function PublishForm({ conn, vhost, initial }: { conn: RabbitConnection; vhost: string; initial: PublishInit }) {
  const [exchange, setExchange] = useState(initial.exchange ?? '');
  const [routingKey, setRoutingKey] = useState(initial.routingKey ?? '');
  const [contentType, setContentType] = useState(initial.contentType ?? 'application/json');
  const [headers, setHeaders] = useState(initial.headers ?? '');
  const [payload, setPayload] = useState(initial.payload ?? '');
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  useEffect(() => setExchange(initial.exchange ?? ''), [initial.exchange]);
  const send = async (): Promise<void> => {
    try {
      const parsed = headers.trim() ? (JSON.parse(headers) as Record<string, unknown>) : undefined;
      const res = await post<{ routed: boolean }>(`${base(conn.id)}/publish`, { vhost, exchange, routingKey, contentType, headers: parsed, payload });
      setResult({
        ok: res.routed,
        text: res.routed ? 'Published and routed to at least one queue.' : 'Published, but no queue received it (check the exchange and routing key).',
      });
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    }
  };
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 pt-6">
        <Alert variant="warning">
          <AlertDescription>Publishing sends a real message to the broker. Be careful on shared or production brokers.</AlertDescription>
        </Alert>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Exchange" hint="Empty = default exchange (routing key is the queue name).">
            <Input className="font-mono" value={exchange} onChange={(e) => setExchange(e.target.value)} />
          </Field>
          <Field label="Routing key">
            <Input className="font-mono" value={routingKey} onChange={(e) => setRoutingKey(e.target.value)} />
          </Field>
          <Field label="Content type">
            <Input className="font-mono" value={contentType} onChange={(e) => setContentType(e.target.value)} />
          </Field>
        </div>
        <Field label="Headers (JSON object, optional)">
          <Textarea rows={2} className="font-mono text-xs" value={headers} onChange={(e) => setHeaders(e.target.value)} />
        </Field>
        <Field label="Payload">
          <Textarea rows={8} className="font-mono text-xs" value={payload} onChange={(e) => setPayload(e.target.value)} />
        </Field>
        {result && (
          <Alert variant={result.ok ? 'default' : 'warning'}>
            <AlertDescription>{result.text}</AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter>
        <Button onClick={() => void send()}>
          <SendIcon /> Publish
        </Button>
      </CardFooter>
    </Card>
  );
}

function Browser({ conn }: { conn: RabbitConnection }) {
  const vhosts = useLoad<string[]>(`${base(conn.id)}/vhosts`, [conn.state]);
  const [vhost, setVhost] = useState<string>();
  const [listeners, setListeners] = useState<{ vhost: string; queue: string }[]>([]);
  const [statuses, setStatuses] = useState<Record<string, RabbitTapStatus>>({});
  const [tab, setTab] = useState('queues');
  const [drafts, setDrafts] = useState<{ id: number; vhost: string; init: PublishInit; unseen: boolean }[]>([]);
  const draftCount = useRef(0);
  const [exchange, setExchange] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string>();
  const active = vhost ?? (vhosts.data?.includes('/') ? '/' : vhosts.data?.[0]);
  const enc = active === undefined ? undefined : encodeURIComponent(active);
  const queues = useLoad<RabbitQueue[]>(enc ? `${base(conn.id)}/queues?vhost=${enc}` : undefined);
  const exchanges = useLoad<RabbitExchange[]>(enc ? `${base(conn.id)}/exchanges?vhost=${enc}` : undefined);
  const taps = useLoad<{ vhost: string; queue: string; status: RabbitTapStatus }[]>(`${base(conn.id)}/taps`, [listeners.length]);
  const needle = search.trim().toLowerCase();
  const listenerKey = (l: { vhost: string; queue: string }): string => `${conn.id}|${l.vhost}|${l.queue}`;

  // Taps that survived a page reload come back as tabs.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !taps.data) {
      return;
    }
    restored.current = true;
    setListeners(taps.data.map((t) => ({ vhost: t.vhost, queue: t.queue })));
    setStatuses(Object.fromEntries(taps.data.map((t) => [`${conn.id}|${t.vhost}|${t.queue}`, t.status])));
  }, [taps.data, conn.id]);
  useEvents('rabbitmq.tap', (e) => {
    const d = e.data as { key: string; status: RabbitTapStatus };
    setStatuses((s) => ({ ...s, [d.key]: d.status }));
  });

  const listen = (queue: string): void => {
    if (active === undefined) {
      return;
    }
    const target = { vhost: active, queue };
    setError(undefined);
    if (!listeners.some((l) => l.vhost === target.vhost && l.queue === target.queue)) {
      setListeners([...listeners, target]);
    }
    setTab(`tap:${listenerKey(target)}`);
    post(`${base(conn.id)}/tap/start`, target).catch((e: Error) => setError(e.message));
  };
  const sendToPublisher = (vhost: string, m: RabbitMessage): void => {
    const contentType = m.properties.content_type ?? m.properties.contentType;
    const init: PublishInit = {
      exchange: m.exchange,
      routingKey: m.routingKey,
      contentType: typeof contentType === 'string' && contentType ? contentType : undefined,
      headers: Object.keys(m.headers ?? {}).length > 0 ? JSON.stringify(m.headers, null, 2) : '',
      payload: m.payload,
    };
    setDrafts((d) => [...d, { id: ++draftCount.current, vhost, init, unseen: true }]);
  };
  const selectTab = (value: string): void => {
    setTab(value);
    if (value.startsWith('draft:')) {
      setDrafts((d) => d.map((x) => (`draft:${x.id}` === value ? { ...x, unseen: false } : x)));
    }
  };
  const closeDraft = (id: number): void => {
    setDrafts((d) => d.filter((x) => x.id !== id));
    setTab((t) => (t === `draft:${id}` ? 'queues' : t));
  };
  const closeListener = (l: { vhost: string; queue: string }): void => {
    setListeners((list) => list.filter((x) => x !== l));
    setTab((t) => (t === `tap:${listenerKey(l)}` ? 'queues' : t));
    post(`${base(conn.id)}/tap/stop`, l).catch((e: Error) => setError(e.message));
  };

  if (vhosts.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{vhosts.error}</AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Virtual host" className="w-56">
          <NativeSelect value={active ?? ''} onChange={(e) => setVhost(e.target.value)}>
            {vhosts.data?.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Search" className="w-64">
          <Input value={search} placeholder="Name contains..." onChange={(e) => setSearch(e.target.value)} />
        </Field>
        <Button
          variant="outline"
          onClick={() => {
            queues.reload();
            exchanges.reload();
            taps.reload();
          }}
        >
          Refresh
        </Button>
      </div>
      <Tabs value={tab} onValueChange={selectTab}>
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="queues">Queues{queues.data ? ` (${queues.data.length})` : ''}</TabsTrigger>
          <TabsTrigger value="exchanges">Exchanges{exchanges.data ? ` (${exchanges.data.length})` : ''}</TabsTrigger>
          <TabsTrigger value="publish">Publish</TabsTrigger>
          {drafts.map((d) => (
            <span key={d.id} className="inline-flex items-center">
              <TabsTrigger value={`draft:${d.id}`} className={`rounded-r-none ${d.unseen ? 'animate-tab-blink' : ''}`}>
                Publish #{d.id}
                {d.vhost !== active && <span className="text-xs text-muted-foreground">({d.vhost})</span>}
              </TabsTrigger>
              <button
                type="button"
                title="Close"
                className="flex h-[calc(100%-1px)] cursor-pointer items-center rounded-r-md px-1.5 text-muted-foreground hover:text-foreground"
                onClick={() => closeDraft(d.id)}
              >
                <XIcon className="size-3.5" />
              </button>
            </span>
          ))}
          {listeners.map((l) => {
            const key = listenerKey(l);
            return (
              <span key={key} className="inline-flex items-center">
                <TabsTrigger value={`tap:${key}`} className="rounded-r-none">
                  <span
                    className={`size-2 rounded-full ${statuses[key] === 'listening' ? 'bg-green-500' : statuses[key] === 'error' ? 'bg-red-500' : 'bg-muted-foreground/50'}`}
                  />
                  <span className="font-mono text-xs">{l.queue}</span>
                  {l.vhost !== active && <span className="text-xs text-muted-foreground">({l.vhost})</span>}
                </TabsTrigger>
                <button
                  type="button"
                  title="Stop listening and close"
                  className="flex h-[calc(100%-1px)] cursor-pointer items-center rounded-r-md px-1.5 text-muted-foreground hover:text-foreground"
                  onClick={() => closeListener(l)}
                >
                  <XIcon className="size-3.5" />
                </button>
              </span>
            );
          })}
        </TabsList>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <TabsContent value="queues">
          {queues.error && (
            <Alert variant="destructive">
              <AlertDescription>{queues.error}</AlertDescription>
            </Alert>
          )}
          <div className="rounded-lg border">
            <Table className="text-sm">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead className="text-right">Messages</TableHead>
                  <TableHead className="text-right">Consumers</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {queues.data
                  ?.filter((x) => x.name.toLowerCase().includes(needle))
                  .map((x) => {
                    const tapped = taps.data?.find((t) => t.vhost === x.vhost && t.queue === x.name);
                    return (
                      <TableRow key={x.name}>
                        <TableCell className="font-mono text-xs">
                          {x.name} {tapped && <Badge variant={TAP_VARIANT[tapped.status]}>{tapped.status}</Badge>}
                        </TableCell>
                        <TableCell className="text-right">{x.messages ?? 0}</TableCell>
                        <TableCell className="text-right">{x.consumers ?? 0}</TableCell>
                        <TableCell className="text-muted-foreground">{x.state}</TableCell>
                        <TableCell className="text-right">
                          <Button size="xs" variant="outline" onClick={() => listen(x.name)}>
                            <EyeIcon /> Messages
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                {queues.data?.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                      No queue in this virtual host.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </TabsContent>
        <TabsContent value="exchanges">
          <div className="rounded-lg border">
            <Table className="text-sm">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Durable</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {exchanges.data
                  ?.filter((x) => x.name.toLowerCase().includes(needle))
                  .map((x) => (
                    <TableRow key={x.name}>
                      <TableCell className="font-mono text-xs">{x.name || '(default)'}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{x.type}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{x.durable ? 'yes' : 'no'}</TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setExchange(x.name);
                            setTab('publish');
                          }}
                        >
                          <SendIcon /> Publish
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
        </TabsContent>
        <TabsContent value="publish">{active !== undefined && <PublishForm conn={conn} vhost={active} initial={{ exchange }} />}</TabsContent>
        {drafts.map((d) => (
          <TabsContent key={d.id} value={`draft:${d.id}`}>
            <PublishForm conn={conn} vhost={d.vhost} initial={d.init} />
          </TabsContent>
        ))}
        {listeners.map((l) => (
          <TabsContent key={listenerKey(l)} value={`tap:${listenerKey(l)}`}>
            <TapView conn={conn} vhost={l.vhost} queue={l.queue} onSend={(m) => sendToPublisher(l.vhost, m)} />
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

export function RabbitMqPage() {
  const list = useLoad<RabbitConnection[]>('/api/rabbitmq/connections');
  const [editing, setEditing] = useState<Partial<RabbitConnection> & { password?: string }>();
  const [openId, setOpenId] = useState<string>();
  const [error, setError] = useState<string>();
  useEvents('rabbitmq.connection', () => list.reload());

  const open = list.data?.find((c) => c.id === openId && c.state === 'running') ?? list.data?.find((c) => c.state === 'running');
  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    list.reload();
  };

  if (editing) {
    return (
      <div className="page flex flex-col gap-6">
        <PageHeader title="RabbitMQ" />
        <Editor
          initial={editing}
          onDone={() => {
            setEditing(undefined);
            list.reload();
          }}
        />
      </div>
    );
  }

  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title="RabbitMQ"
        description="Connect to a broker, optionally through a port-forward (for example kubectl to AKS), then browse exchanges and queues and read messages live."
      />
      <div>
        <Button onClick={() => setEditing({ ...BLANK })}>
          <PlusIcon /> New connection
        </Button>
      </div>
      <h2 className="text-lg font-semibold">Available connections</h2>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {list.data?.length === 0 && (
        <EmptyState
          icon={<RabbitIcon />}
          title="No connection yet"
          description="Add a RabbitMQ connection and, if the broker is only reachable through a tunnel, the commands that open it."
          action={<Button onClick={() => setEditing({ ...BLANK })}>New connection</Button>}
        />
      )}
      <div className="flex flex-col gap-3">
        {list.data?.map((c) => {
          const busy = c.state === 'starting' || c.state === 'running';
          return (
            <Card key={c.id} className={c.id === open?.id ? 'ring-1 ring-ring' : undefined}>
              <CardContent className="flex flex-col gap-3 pt-6">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-medium">{c.name}</span>
                  <Badge variant={STATE_VARIANT[c.state]}>{c.state}</Badge>
                  {c.version && <span className="text-xs text-muted-foreground">RabbitMQ {c.version}</span>}
                  <span className="font-mono text-xs text-muted-foreground">
                    {c.host}:{c.mgmtPort} / {c.amqpPort}
                    {c.forward.enabled ? ' via port-forward' : ''}
                  </span>
                  <div className="ml-auto flex flex-wrap items-center gap-2">
                    {c.state === 'running' && c.id !== open?.id && (
                      <Button size="sm" variant="outline" onClick={() => setOpenId(c.id)}>
                        <EyeIcon /> Browse
                      </Button>
                    )}
                    {busy ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void run(() => post(`${base(c.id)}/stop`)).then(() => c.id === openId && setOpenId(undefined))}
                      >
                        <SquareIcon /> Stop
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        onClick={() => {
                          setOpenId(c.id);
                          void run(() => post(`${base(c.id)}/start`));
                        }}
                      >
                        <PlayIcon /> Start
                      </Button>
                    )}
                    <Button size="icon-sm" variant="ghost" title="Edit" onClick={() => setEditing({ ...c, password: '' })}>
                      <PencilIcon />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title="Delete"
                      onClick={() => confirm(`Delete ${c.name}?`) && void run(() => del(base(c.id))).then(() => c.id === openId && setOpenId(undefined))}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>
                {c.state === 'failed' && c.error && (
                  <Alert variant="destructive">
                    <AlertDescription>{c.error}</AlertDescription>
                  </Alert>
                )}
                {c.forward.enabled && (c.state === 'starting' || c.state === 'failed' || c.id === openId) && <LogPanel id={c.id} />}
              </CardContent>
            </Card>
          );
        })}
      </div>
      {open?.state === 'running' && (
        <Card>
          <CardHeader>
            <CardTitle>{open.name}</CardTitle>
          </CardHeader>
          <CardContent>
            <Browser conn={open} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
