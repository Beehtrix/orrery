/**
 * RabbitMQ broker browser: connections that start through a simulated port-forward, a payments broker with
 * queues and exchanges, and queue taps that stream realistic MassTransit and legacy XML messages while listening.
 */
import type { RabbitConnection, RabbitExchange, RabbitMessage, RabbitQueue, RabbitTapStatus } from '../../types';
import { DemoHttpError, route } from '../router';
import { emit, MINUTE, newId, sleep } from '../util';
import { PROJECT } from '../world';

interface Runtime {
  state: RabbitConnection['state'];
  logs: string[];
  version?: string;
  startedAt?: number;
  error?: string;
}

type Saved = Omit<RabbitConnection, 'state' | 'error' | 'version' | 'startedAt'>;

interface Produced {
  exchange: string;
  routingKey: string;
  contentType: string;
  payload: string;
  headers: Record<string, unknown>;
  type?: string;
}

interface QueueDef extends RabbitQueue {
  bindings: { exchange: string; key: string }[];
  make: () => Produced;
}

interface Tap {
  connId: string;
  vhost: string;
  queue: string;
  status: RabbitTapStatus;
  text: string;
  messages: RabbitMessage[];
  nextId: number;
  timer?: ReturnType<typeof setTimeout>;
}

const connections = new Map<string, Saved>();
const runtimes = new Map<string, Runtime>();
const taps = new Map<string, Tap>();
const tapKey = (id: string, vhost: string, queue: string): string => `${id}|${vhost}|${queue}`;

const forwardCommands = (env: 'dev' | 'stg'): string => `az aks get-credentials -g rg-${PROJECT.toLowerCase()}-${env} -n aks-${PROJECT.toLowerCase()}-${env} --overwrite-existing
kubelogin convert-kubeconfig -l azurecli
kubectl port-forward -n rabbitmq svc/rabbitmq 15672:15672 5672:5672`;

function seedConnections(): void {
  const add = (c: Saved, rt?: Runtime): void => {
    connections.set(c.id, c);
    if (rt) {
      runtimes.set(c.id, rt);
    }
  };
  add(
    { id: 'rmq-stg', name: 'Staging (AKS)', host: '127.0.0.1', mgmtPort: 15672, amqpPort: 5672, username: 'orrery-ro', tls: false, forward: { enabled: true, commands: forwardCommands('stg') }, passwordSet: true },
    {
      state: 'running',
      version: '3.13.7',
      startedAt: Date.now() - 26 * MINUTE,
      logs: [
        `+ az aks get-credentials -g rg-northwind-stg -n aks-northwind-stg --overwrite-existing`,
        'Merged "aks-northwind-stg" as current context in /home/node/.kube/config',
        '+ kubelogin convert-kubeconfig -l azurecli',
        '+ kubectl port-forward -n rabbitmq svc/rabbitmq 15672:15672 5672:5672',
        'Forwarding from 127.0.0.1:15672 -> 15672',
        'Forwarding from 127.0.0.1:5672 -> 5672',
        'Handling connection for 15672',
        'Handling connection for 5672',
      ],
    },
  );
  add({ id: 'rmq-dev', name: 'Development (AKS)', host: '127.0.0.1', mgmtPort: 25672, amqpPort: 25673, username: 'orrery', tls: false, forward: { enabled: true, commands: forwardCommands('dev').replace('15672:15672 5672:5672', '25672:15672 25673:5672') }, passwordSet: true });
  add({ id: 'rmq-local', name: 'Local Docker', host: 'localhost', mgmtPort: 15672, amqpPort: 5672, username: 'guest', tls: false, forward: { enabled: false, commands: '' }, passwordSet: true });
}

// ---------- broker content ----------

const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];
const hex = (n: number): string => [...Array(n)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
const guid = (): string => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;
const money = (min: number, max: number): number => Math.round((min + Math.random() * (max - min)) * 100) / 100;
const CUSTOMERS = ['Fabrikam Outdoor', 'Tailspin Travel', 'Wide World Importers', 'Adventure Works Cycles', 'Litware Clinics', 'Proseware Legal', 'Woodgrove Dental', 'Alpine Ski House'];
const CURRENCIES = ['CAD', 'USD', 'EUR', 'GBP'];
const pods = { payments: ['payments-api-7d9f8c6b5-x2kqp', 'payments-api-7d9f8c6b5-m4tzn'], invoices: ['invoice-worker-5c8d7f9b4-qq8rw'], bff: ['billing-bff-6b7c9d8f5-lp2vd'] };

/** A MassTransit envelope, as the services publish them. */
function envelope(type: string, exchange: string, routingKey: string, pod: string, message: Record<string, unknown>): Produced {
  const id = guid();
  const corr = guid();
  const body = {
    messageId: id,
    correlationId: corr,
    conversationId: guid(),
    sourceAddress: `rabbitmq://rabbitmq.stg.svc/${pod}_bus_${hex(6)}`,
    destinationAddress: `rabbitmq://rabbitmq.stg.svc/${exchange}`,
    messageType: [`urn:message:Contoso.Payments.Contracts:${type}`],
    message,
    sentTime: new Date().toISOString(),
    headers: {},
    host: { machineName: pod, processName: 'dotnet', frameworkVersion: '9.0.4', massTransitVersion: '8.3.6', operatingSystemVersion: 'Unix 6.6.0' },
  };
  return {
    exchange,
    routingKey,
    contentType: 'application/vnd.masstransit+json',
    payload: JSON.stringify(body, null, 2),
    headers: { 'MT-Activity-Id': `00-${hex(32)}-${hex(16)}-01`, 'MT-Host-MachineName': pod, 'x-correlation-id': corr },
    type,
  };
}

const paymentCaptured = (): Produced => {
  const currency = pick(CURRENCIES);
  return envelope('PaymentCaptured', 'payments.events', 'payment.captured', pick(pods.payments), {
    paymentId: `pay_${hex(14)}`,
    orderId: `ORD-${100_000 + Math.floor(Math.random() * 900_000)}`,
    customer: { id: guid(), name: pick(CUSTOMERS) },
    amount: { value: money(19, 2400), currency },
    card: { brand: pick(['visa', 'mastercard', 'amex']), last4: String(1000 + Math.floor(Math.random() * 9000)) },
    processorReference: `ch_${hex(20)}`,
    capturedAt: new Date().toISOString(),
  });
};

const refundRequested = (): Produced => {
  const captured = money(120, 1800);
  return envelope('RefundRequested', 'payments.commands', 'refund.request', pick(pods.payments), {
    refundId: `rf_${hex(12)}`,
    paymentId: `pay_${hex(14)}`,
    amount: { value: Math.round(captured * pick([0.25, 0.5, 1]) * 100) / 100, currency: pick(CURRENCIES) },
    capturedAmount: captured,
    partial: true,
    reason: pick(['customer_request', 'duplicate', 'service_not_rendered']),
    requestedBy: 'alex.rivera@contoso.example',
  });
};

const invoiceGenerated = (): Produced =>
  envelope('InvoiceGenerated', 'invoices.events', 'invoice.generated', pick(pods.invoices), {
    invoiceId: `INV-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
    customer: { id: guid(), name: pick(CUSTOMERS), language: pick(['en-CA', 'fr-CA', 'en-US', 'de-DE', 'en-GB']) },
    total: { value: money(49, 9800), currency: pick(CURRENCIES) },
    lines: 1 + Math.floor(Math.random() * 12),
    pdf: { blob: `invoices/${new Date().toISOString().slice(0, 7)}/${hex(10)}.pdf`, template: pick(['invoice-v3.en', 'invoice-v3.fr', 'invoice-v3.de']), pages: 1 + Math.floor(Math.random() * 3) },
    generatedAt: new Date().toISOString(),
  });

const invoiceRequested = (): Produced =>
  envelope('InvoiceRequested', 'invoices.commands', 'invoice.request', pick(pods.bff), {
    billingRunId: guid(),
    customerId: guid(),
    period: new Date().toISOString().slice(0, 7),
    preferredLanguage: pick(['en-CA', 'fr-CA', null]),
  });

const webhookFailed = (): Produced => {
  const attempt = 1 + Math.floor(Math.random() * 5);
  return envelope('WebhookDeliveryFailed', 'payments.events', 'webhook.delivery.failed', pick(pods.payments), {
    deliveryId: `whd_${hex(12)}`,
    endpoint: `https://hooks.${pick(['fabrikam', 'tailspin', 'litware', 'proseware'])}.example/payments`,
    event: pick(['payment.captured', 'refund.completed', 'invoice.paid']),
    attempt,
    status: pick([502, 503, 504, 0]),
    error: pick(['upstream timed out after 10000 ms', 'connection reset by peer', 'Service Unavailable']),
    nextAttemptAt: new Date(Date.now() + 2 ** attempt * 30_000).toISOString(),
  });
};

const notification = (): Produced =>
  envelope('CustomerNotificationRequested', 'notifications', 'notification.email', pick(pods.payments), {
    template: pick(['payment-receipt', 'refund-confirmation', 'card-expiring']),
    to: `billing@${pick(['fabrikam', 'tailspin', 'woodgrove', 'alpineskihouse'])}.example`,
    locale: pick(['en', 'fr', 'de']),
    data: { amount: money(10, 900), currency: pick(CURRENCIES) },
  });

function erpInvoiceXml(): Produced {
  const total = money(80, 6400);
  const tax = Math.round(total * 0.13 * 100) / 100;
  const payload = `<?xml version="1.0" encoding="utf-8"?>
<InvoiceExport xmlns="urn:contoso:erp:invoices:v2" exportId="${guid()}" createdAt="${new Date().toISOString()}">
  <Invoice number="INV-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}" currency="${pick(CURRENCIES)}">
    <Customer id="C-${10_000 + Math.floor(Math.random() * 89_999)}">${pick(CUSTOMERS)}</Customer>
    <Lines>
      <Line sku="PAY-PLAT-STD" quantity="${1 + Math.floor(Math.random() * 40)}" amount="${(total - tax).toFixed(2)}" />
    </Lines>
    <Tax code="HST-ON" amount="${tax.toFixed(2)}" />
    <Total>${total.toFixed(2)}</Total>
  </Invoice>
</InvoiceExport>`;
  return { exchange: 'erp.export', routingKey: 'invoice.export', contentType: 'application/xml', payload, headers: { 'x-source': 'invoice-worker', 'x-schema': 'InvoiceExport/v2' }, type: 'InvoiceExport' };
}

const deadLettered = (): Produced => {
  const original = pick([paymentCaptured, invoiceGenerated, refundRequested])();
  return {
    ...original,
    exchange: 'payments.dead-letter',
    headers: {
      ...original.headers,
      'MT-Fault-ExceptionType': pick(['System.TimeoutException', 'Npgsql.PostgresException', 'System.InvalidOperationException']),
      'MT-Fault-Message': pick(['The operation has timed out.', '23505: duplicate key value violates unique constraint "pk_refunds"', 'Sequence contains no elements']),
      'MT-Reason': 'fault',
      'x-death': [{ count: 3, reason: 'rejected', queue: original.routingKey.includes('invoice') ? 'invoice-worker.invoice-generated' : 'payments-api.refund-requested', time: new Date().toISOString() }],
    },
  };
};

const EXCHANGES: RabbitExchange[] = [
  { name: '', vhost: '/', type: 'direct', durable: true },
  { name: 'amq.direct', vhost: '/', type: 'direct', durable: true },
  { name: 'amq.fanout', vhost: '/', type: 'fanout', durable: true },
  { name: 'amq.topic', vhost: '/', type: 'topic', durable: true },
  { name: 'amq.headers', vhost: '/', type: 'headers', durable: true },
  { name: 'payments.events', vhost: '/', type: 'topic', durable: true },
  { name: 'payments.commands', vhost: '/', type: 'direct', durable: true },
  { name: 'payments.dead-letter', vhost: '/', type: 'fanout', durable: true },
  { name: 'invoices.events', vhost: '/', type: 'topic', durable: true },
  { name: 'invoices.commands', vhost: '/', type: 'direct', durable: true },
  { name: 'notifications', vhost: '/', type: 'topic', durable: true },
  { name: '', vhost: 'legacy-erp', type: 'direct', durable: true },
  { name: 'amq.direct', vhost: 'legacy-erp', type: 'direct', durable: true },
  { name: 'erp.export', vhost: 'legacy-erp', type: 'direct', durable: true },
];

const q = (name: string, vhost: string, messages: number, consumers: number, bindings: [string, string][], make: () => Produced): QueueDef => ({
  name,
  vhost,
  messages,
  consumers,
  state: 'running',
  bindings: bindings.map(([exchange, key]) => ({ exchange, key })),
  make,
});

const QUEUES: QueueDef[] = [
  q('invoice-worker.payment-captured', '/', 4, 3, [['payments.events', 'payment.captured']], paymentCaptured),
  q('billing-bff.payment-captured', '/', 0, 2, [['payments.events', 'payment.*']], paymentCaptured),
  q('payments-api.refund-requested', '/', 2, 2, [['payments.commands', 'refund.request']], refundRequested),
  q('invoice-worker.invoice-requested', '/', 18, 4, [['invoices.commands', 'invoice.request']], invoiceRequested),
  q('billing-bff.invoice-generated', '/', 1, 2, [['invoices.events', 'invoice.generated']], invoiceGenerated),
  q('notification-hub.invoice-generated', '/', 0, 3, [['invoices.events', 'invoice.#']], invoiceGenerated),
  q('payments-api.webhook-retries', '/', 47, 1, [['payments.events', 'webhook.delivery.failed']], webhookFailed),
  q('notification-hub.email', '/', 6, 3, [['notifications', 'notification.email']], notification),
  q('payments.dead-letter', '/', 5, 0, [['payments.dead-letter', '']], deadLettered),
  q('erp-connector.invoice-export', 'legacy-erp', 9, 1, [['erp.export', 'invoice.export']], erpInvoiceXml),
  q('erp-connector.invoice-export.error', 'legacy-erp', 2, 0, [['erp.export', 'invoice.export.error']], erpInvoiceXml),
];

const findQueue = (vhost: string, name: string): QueueDef | undefined => QUEUES.find((x) => x.vhost === vhost && x.name === name);

function topicMatch(pattern: string, key: string): boolean {
  const re = pattern
    .split('.')
    .map((w) => (w === '#' ? '.*' : w === '*' ? '[^.]+' : w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('\\.');
  return new RegExp(`^${re}$`).test(key);
}

function routesTo(vhost: string, exchange: string, routingKey: string): QueueDef[] {
  if (!exchange) {
    return QUEUES.filter((x) => x.vhost === vhost && x.name === routingKey);
  }
  const type = EXCHANGES.find((e) => e.vhost === vhost && e.name === exchange)?.type;
  return QUEUES.filter((x) => x.vhost === vhost && x.bindings.some((b) => b.exchange === exchange && (type === 'fanout' || (type === 'topic' ? topicMatch(b.key, routingKey) : b.key === routingKey))));
}

// ---------- connection lifecycle ----------

function need(id: string): Saved {
  const c = connections.get(id);
  if (!c) {
    throw new DemoHttpError(404, 'Connection not found');
  }
  return c;
}

function view(c: Saved): RabbitConnection {
  const rt = runtimes.get(c.id);
  return { ...c, state: rt?.state ?? 'stopped', error: rt?.error, version: rt?.version, startedAt: rt?.startedAt };
}

const publishConnection = (id: string, rt: Runtime): void => emit('rabbitmq.connection', { id, state: rt.state, error: rt.error });

function log(id: string, rt: Runtime, line: string): void {
  rt.logs.push(line);
  emit('rabbitmq.log', { id, line });
}

function running(id: string): void {
  need(id);
  if (runtimes.get(id)?.state !== 'running') {
    throw new DemoHttpError(409, 'The connection is not started.');
  }
}

async function bringUp(c: Saved, rt: Runtime): Promise<void> {
  if (c.forward.enabled) {
    const lines = c.forward.commands.split('\n').filter((l) => l.trim());
    for (const cmd of lines) {
      await sleep(500 + Math.random() * 400);
      if (rt.state !== 'starting') {
        return;
      }
      log(c.id, rt, `+ ${cmd.trim()}`);
      const cluster = /-n (\S+)/.exec(cmd)?.[1];
      if (cmd.includes('get-credentials') && cluster) {
        await sleep(900);
        log(c.id, rt, `Merged "${cluster}" as current context in /home/node/.kube/config`);
      }
      const ports = [...cmd.matchAll(/(\d+):(\d+)/g)];
      if (cmd.includes('port-forward')) {
        await sleep(700);
        ports.forEach((p) => log(c.id, rt, `Forwarding from 127.0.0.1:${p[1]} -> ${p[2]}`));
      }
    }
  }
  await sleep(c.forward.enabled ? 600 : 1200);
  if (rt.state !== 'starting') {
    return;
  }
  if (c.forward.enabled) {
    log(c.id, rt, `Handling connection for ${c.mgmtPort}`);
  }
  rt.state = 'running';
  rt.version = c.id === 'rmq-local' ? '4.0.5' : '3.13.7';
  rt.startedAt = Date.now();
  publishConnection(c.id, rt);
}

function stopTaps(id: string): void {
  for (const [key, tap] of [...taps]) {
    if (tap.connId === id) {
      clearTimeout(tap.timer);
      taps.delete(key);
      emit('rabbitmq.tap', { key, status: 'stopped', text: 'Not listening', reset: true });
    }
  }
}

function stop(id: string): RabbitConnection {
  const c = need(id);
  const rt = runtimes.get(id);
  if (rt && rt.state !== 'stopped') {
    stopTaps(id);
    if (c.forward.enabled) {
      log(id, rt, '[commands stopped]');
    }
    rt.state = 'stopped';
    rt.error = undefined;
    rt.startedAt = undefined;
    publishConnection(id, rt);
  }
  return view(c);
}

function save(input: Partial<RabbitConnection> & { password?: string }, id?: string): RabbitConnection {
  if (!input.name?.trim()) {
    throw new DemoHttpError(400, 'Name is required.');
  }
  if (!input.host?.trim()) {
    throw new DemoHttpError(400, 'Host is required.');
  }
  const previous = id ? need(id) : undefined;
  if (id) {
    stop(id);
  }
  const c: Saved = {
    id: id ?? newId('rmq'),
    name: input.name.trim(),
    host: input.host.trim(),
    mgmtPort: Number(input.mgmtPort) || 15672,
    amqpPort: Number(input.amqpPort) || 5672,
    username: input.username?.trim() || 'guest',
    tls: !!input.tls,
    forward: { enabled: !!input.forward?.enabled, commands: input.forward?.commands ?? '' },
    passwordSet: !!input.password || !!previous?.passwordSet,
  };
  connections.set(c.id, c);
  return view(c);
}

// ---------- taps ----------

function toMessage(tap: Tap, p: Produced, redelivered: boolean, timestamp: number): RabbitMessage {
  return {
    id: tap.nextId++,
    timestamp,
    exchange: p.exchange,
    routingKey: p.routingKey,
    redelivered,
    size: new TextEncoder().encode(p.payload).length,
    properties: {
      content_type: p.contentType,
      delivery_mode: 2,
      message_id: guid(),
      ...(p.type ? { type: p.type } : {}),
      timestamp: Math.floor(timestamp / 1000),
    },
    headers: p.headers,
    format: p.contentType.includes('xml') ? 'xml' : 'json',
    payload: p.payload,
  };
}

function snapshot(id: string, vhost: string, queue: string): { status: RabbitTapStatus; text: string; messages: RabbitMessage[] } {
  const tap = taps.get(tapKey(id, vhost, queue));
  return { status: tap?.status ?? 'stopped', text: tap?.text ?? 'Not listening', messages: tap?.messages ?? [] };
}

function setTap(tap: Tap, status: RabbitTapStatus, text: string, reset = false): void {
  tap.status = status;
  tap.text = text;
  emit('rabbitmq.tap', { key: tapKey(tap.connId, tap.vhost, tap.queue), status, text, reset });
}

function add(tap: Tap, entries: RabbitMessage[]): void {
  tap.messages.push(...entries);
  tap.messages.splice(0, Math.max(0, tap.messages.length - 2000));
  emit('rabbitmq.messages', { key: tapKey(tap.connId, tap.vhost, tap.queue), entries });
}

/** New traffic every few seconds while listening; busy queues get small bursts. */
function follow(tap: Tap, def: QueueDef): void {
  const busy = def.consumers! >= 3 || def.messages! > 10;
  tap.timer = setTimeout(
    () => {
      if (tap.status !== 'listening') {
        return;
      }
      const count = busy && Math.random() < 0.35 ? 2 + Math.floor(Math.random() * 2) : 1;
      add(
        tap,
        [...Array(count)].map((_, i) => toMessage(tap, def.make(), false, Date.now() - (count - i) * 37)),
      );
      follow(tap, def);
    },
    (busy ? 1800 : 3200) + Math.random() * 2500,
  );
}

async function startTap(id: string, vhost: string, queue: string): Promise<void> {
  running(id);
  const def = findQueue(vhost, queue);
  if (!def) {
    throw new DemoHttpError(502, `Management API 404: queue '${queue}' in vhost '${vhost}' not found`);
  }
  const key = tapKey(id, vhost, queue);
  const tap: Tap = taps.get(key) ?? { connId: id, vhost, queue, status: 'stopped', text: '', messages: [], nextId: 1 };
  if (tap.timer || tap.status === 'connecting') {
    return;
  }
  taps.set(key, tap);
  setTap(tap, 'connecting', 'Connecting...');
  await sleep(700);
  if (taps.get(key) !== tap) {
    return;
  }
  tap.messages = [];
  tap.nextId = 1;
  const backlog = Math.min(def.messages ?? 0, 25);
  const now = Date.now();
  tap.messages = [...Array(backlog)].map((_, i) => toMessage(tap, def.make(), true, now - (backlog - i) * (40_000 + Math.random() * 60_000)));
  setTap(tap, 'listening', `Listening on ${queue} via amq.gen-${hex(4)}${hex(18)} (${def.bindings.length} binding(s))`, true);
  follow(tap, def);
}

function stopTap(id: string, vhost: string, queue: string): void {
  const tap = taps.get(tapKey(id, vhost, queue));
  if (tap) {
    clearTimeout(tap.timer);
    tap.timer = undefined;
    setTap(tap, 'stopped', 'Not listening');
  }
}

const target = (body: unknown): { vhost: string; queue: string } => {
  const b = (body ?? {}) as { vhost?: unknown; queue?: unknown };
  if (typeof b.vhost !== 'string' || typeof b.queue !== 'string' || !b.queue) {
    throw new DemoHttpError(400, 'vhost and queue are required');
  }
  return { vhost: b.vhost, queue: b.queue };
};

const vhostParam = (query: URLSearchParams): string => {
  const v = query.get('vhost');
  if (!v) {
    throw new DemoHttpError(400, 'vhost is required');
  }
  return v;
};

seedConnections();

// ---------- endpoints ----------

const BASE = '/api/rabbitmq/connections';

route('GET', BASE, () => [...connections.values()].map(view));
route('POST', BASE, (req) => save(req.body as Partial<RabbitConnection> & { password?: string }));
route('GET', `${BASE}/:id`, (req) => view(need(req.params.id)));
route('PUT', `${BASE}/:id`, (req) => save(req.body as Partial<RabbitConnection> & { password?: string }, req.params.id));
route('DELETE', `${BASE}/:id`, (req) => {
  stop(req.params.id);
  connections.delete(req.params.id);
  runtimes.delete(req.params.id);
  return { ok: true };
});

route('POST', `${BASE}/:id/start`, (req) => {
  const c = need(req.params.id);
  if (!c.passwordSet) {
    throw new DemoHttpError(400, 'No password stored; edit the connection to set one.');
  }
  const existing = runtimes.get(c.id);
  if (existing && (existing.state === 'starting' || existing.state === 'running')) {
    return view(c);
  }
  const rt: Runtime = { state: 'starting', logs: [] };
  runtimes.set(c.id, rt);
  publishConnection(c.id, rt);
  void bringUp(c, rt);
  return view(c);
});
route('POST', `${BASE}/:id/stop`, (req) => stop(req.params.id));
route('GET', `${BASE}/:id/logs`, (req) => {
  need(req.params.id);
  return { lines: runtimes.get(req.params.id)?.logs ?? [] };
});

route('GET', `${BASE}/:id/vhosts`, (req) => {
  running(req.params.id);
  return ['/', 'legacy-erp'];
});
route('GET', `${BASE}/:id/queues`, (req): RabbitQueue[] => {
  running(req.params.id);
  const vhost = vhostParam(req.query);
  return QUEUES.filter((x) => x.vhost === vhost).map(({ name, messages, consumers, state }) => ({ name, vhost, messages, consumers, state }));
});
route('GET', `${BASE}/:id/exchanges`, (req) => {
  running(req.params.id);
  const vhost = vhostParam(req.query);
  return EXCHANGES.filter((e) => e.vhost === vhost);
});

route('GET', `${BASE}/:id/taps`, (req) =>
  [...taps.values()].filter((t) => t.connId === req.params.id && t.status !== 'stopped').map((t) => ({ vhost: t.vhost, queue: t.queue, status: t.status })),
);
route('GET', `${BASE}/:id/tap`, (req) => snapshot(req.params.id, vhostParam(req.query), req.query.get('queue') ?? ''));
route('POST', `${BASE}/:id/tap/start`, async (req) => {
  const t = target(req.body);
  await startTap(req.params.id, t.vhost, t.queue);
  return snapshot(req.params.id, t.vhost, t.queue);
});
route('POST', `${BASE}/:id/tap/stop`, (req) => {
  const t = target(req.body);
  stopTap(req.params.id, t.vhost, t.queue);
  return { ok: true };
});
route('POST', `${BASE}/:id/tap/clear`, (req) => {
  const t = target(req.body);
  const tap = taps.get(tapKey(req.params.id, t.vhost, t.queue));
  if (tap) {
    tap.messages = [];
    setTap(tap, tap.status, tap.text, true);
  }
  return { ok: true };
});

route('POST', `${BASE}/:id/publish`, (req) => {
  running(req.params.id);
  const b = req.body as { vhost?: string; exchange?: string; routingKey?: string; payload?: string; contentType?: string; headers?: unknown };
  if (typeof b.vhost !== 'string') {
    throw new DemoHttpError(400, 'vhost is required');
  }
  if (b.headers !== undefined && (typeof b.headers !== 'object' || b.headers === null || Array.isArray(b.headers))) {
    throw new DemoHttpError(400, 'Headers must be a JSON object.');
  }
  const exchange = (b.exchange ?? '').trim();
  const routingKey = (b.routingKey ?? '').trim();
  if (exchange && !EXCHANGES.some((e) => e.vhost === b.vhost && e.name === exchange)) {
    throw new DemoHttpError(502, `Management API 404: exchange '${exchange}' in vhost '${b.vhost}' not found`);
  }
  const targets = routesTo(b.vhost, exchange, routingKey);
  const payload = String(b.payload ?? '');
  const contentType = b.contentType?.trim() || 'text/plain';
  for (const def of targets) {
    const tap = taps.get(tapKey(req.params.id, b.vhost, def.name));
    if (tap?.status === 'listening') {
      const m = toMessage(tap, { exchange, routingKey, contentType, payload, headers: (b.headers as Record<string, unknown>) ?? {} }, false, Date.now());
      const trimmed = payload.trim();
      m.format = trimmed.startsWith('<') ? 'xml' : /^[{[]/.test(trimmed) ? 'json' : 'text';
      add(tap, [m]);
    }
  }
  return { routed: targets.length > 0 };
});
