import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { type AppEvent, bus, type NotificationKind } from './events.js';
import { secrets, settings } from './settings.js';
import { retryAfterMs } from './trackers/common.js';
import { flowAuthHeader } from './flowAuth.js';
import { errorMessage } from './util.js';

/**
 * Team chat channels: the app's notifications posted to Slack, Microsoft Teams and Discord through each one's incoming
 * webhook. Send-only, so nothing has to reach this server from the outside. The webhook URL carries its own secret and is
 * kept in the vault.
 *
 * - Slack: https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks
 * - Microsoft Teams: the Workflows "When a Teams webhook request is received" trigger (Office 365 connectors were
 *   retired in May 2026): https://learn.microsoft.com/en-us/connectors/teams/
 * - Discord: https://docs.discord.com/developers/resources/webhook#execute-webhook
 * - Anything else (Mattermost, Rocket.Chat, Google Chat, n8n, Zapier...): a plain JSON POST, see genericPayload.
 */
export type ChatKind = 'slack' | 'teams' | 'discord' | 'webhook';

export const CHAT_KINDS: ChatKind[] = ['slack', 'teams', 'discord', 'webhook'];

/** How each kind is named in messages. */
const APP_NAMES: Record<ChatKind, string> = { slack: 'Slack', teams: 'Teams', discord: 'Discord', webhook: 'The webhook' };

/** What a channel can pick: the app's notifications, and the release announcements people edit before they go out. */
export type ChatEvent = NotificationKind | 'release';

export const NOTIFICATION_KINDS: ChatEvent[] = [
  'agentInput',
  'prReady',
  'deployment',
  'flow',
  'dependabot',
  'review',
  'update',
  'e2e',
  'automation',
  'release',
];

export interface ChatChannel {
  id: string;
  name: string;
  kind: ChatKind;
  /** Notifications posted to it. */
  events: ChatEvent[];
  enabled: boolean;
}

export interface ChatStatus {
  lastOkAt?: number;
  lastError?: string;
  lastErrorAt?: number;
}

export interface ChatMessage {
  kind: ChatEvent | 'test';
  title: string;
  body: string;
  /** Absolute link to open, or none. */
  url?: string;
  /** Name of the link's button; "Open in Orrery" when none. */
  linkTitle?: string;
  /** People named as @Name in the body: Teams turns the ones with an e-mail into mentions. */
  people?: { name: string; email?: string }[];
}

const KEY = 'chat.channels';
const urlKey = (id: string): string => `chat.channel.${id}.url`;

const LABELS: Record<ChatEvent | 'test', string> = {
  agentInput: 'An agent needs you',
  prReady: 'Pull request ready to merge',
  deployment: 'Deployment',
  flow: 'Flow',
  dependabot: 'Dependabot',
  review: 'Team review requested',
  update: 'Orrery update',
  e2e: 'End-to-end test',
  automation: 'Automation',
  release: 'Release announcement',
  test: 'Test message',
};

/** Same hues as the browser notifications. */
const COLORS: Record<ChatEvent | 'test', number> = {
  agentInput: 0xf59e0b,
  prReady: 0x10b981,
  deployment: 0x0ea5e9,
  flow: 0x6366f1,
  dependabot: 0x8b5cf6,
  review: 0xf43f5e,
  update: 0x14b8a6,
  e2e: 0xa855f7,
  automation: 0x64748b,
  release: 0x0ea5e9,
  test: 0x6366f1,
};

/**
 * Least time between two posts to one channel: Slack allows about one message a second per channel; Teams throttles
 * a webhook above four requests a second; Discord answers 429 with how long to wait.
 */
const SPACING_MS: Record<ChatKind, number> = { slack: 1000, teams: 250, discord: 0, webhook: 250 };
/** Longest wait a 429 may ask for before the message is dropped. */
const MAX_RETRY_WAIT_MS = 60_000;

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// ---------- payloads ----------

/** Slack mrkdwn: only &, < and > are escaped ("only the specific characters shown above will be decoded"). */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Slack: Block Kit with `text` as the notification fallback. Header is plain_text up to 150 characters, section text
 * up to 3000, context up to 10 elements. Links are <url|text>. No buttons: a button still sends an interaction
 * payload, which needs an app with a request URL.
 */
export function slackPayload(m: ChatMessage): Record<string, unknown> {
  const label = LABELS[m.kind];
  const link = m.url ? ` · <${m.url.replace(/[|>]/g, encodeURIComponent)}|${slackEscape(m.linkTitle ?? 'Open in Orrery')}>` : '';
  return {
    text: clip(`${m.title}${m.body ? `: ${m.body}` : ''}`, 4000),
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: clip(m.title || label, 150) } },
      ...(m.body.trim() ? [{ type: 'section', text: { type: 'mrkdwn', text: clip(slackEscape(m.body), 3000) } }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(`${slackEscape(label)}${link}`, 3000) }] },
    ],
  };
}

/**
 * Teams Workflows webhook: `{type: "message", attachments: [{contentType: "application/vnd.microsoft.card.adaptive",
 * contentUrl: null, content}]}`. Card text supports basic Markdown, no HTML; Action.OpenUrl is supported. Messages are
 * limited to 28 KB.
 */
export function teamsPayload(m: ChatMessage): Record<string, unknown> {
  if (m.people) {
    return teamsCard(m.title || LABELS[m.kind], m.body, m.people, m.url, m.linkTitle);
  }
  const card = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.2',
    body: [
      { type: 'TextBlock', text: clip(m.title || LABELS[m.kind], 300), weight: 'Bolder', size: 'Medium', wrap: true },
      ...(m.body.trim() ? [{ type: 'TextBlock', text: clip(m.body, 20_000), wrap: true }] : []),
      { type: 'TextBlock', text: LABELS[m.kind], isSubtle: true, size: 'Small', spacing: 'Small', wrap: true },
    ],
    actions: m.url ? [{ type: 'Action.OpenUrl', title: m.linkTitle ?? 'Open in Orrery', url: m.url }] : [],
  };
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] };
}

/**
 * Adaptive card of a message that tags people: `@Name` of a known person (one with an e-mail) becomes a mention, URLs become
 * links. Workflows that post the whole body need the card at the top, the Teams webhook template reads attachments: both are sent.
 */
export function teamsCard(
  title: string,
  text: string,
  people: { name: string; email?: string }[],
  url?: string,
  linkTitle = 'Open in Orrery',
): Record<string, unknown> {
  const tagged = people.filter((p): p is { name: string; email: string } => !!p.email && text.includes(`@${p.name}`));
  let body = text.replace(/(?<!\]\()\bhttps?:\/\/[^\s)]+/g, (link) => `[${link}](${link})`);
  for (const p of tagged) {
    body = body.split(`@${p.name}`).join(`<at>${p.name}</at>`);
  }
  const card = {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body: [
      { type: 'TextBlock', weight: 'Bolder', size: 'Medium', wrap: true, text: title },
      ...body
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => ({ type: 'TextBlock', wrap: true, spacing: 'Small', text: l })),
    ],
    actions: url ? [{ type: 'Action.OpenUrl', title: linkTitle, url }] : [],
    msteams: { width: 'Full', entities: tagged.map((p) => ({ type: 'mention', text: `<at>${p.name}</at>`, mentioned: { id: p.email, name: p.name } })) },
  };
  return { ...card, attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }] };
}

/**
 * Discord Execute Webhook: one embed (title 256, description 4096, footer 2048; 6000 in all). Mentions are turned off
 * with `allowed_mentions: {parse: []}`, so text from work items cannot ping anyone.
 */
export function discordPayload(m: ChatMessage, now = new Date()): Record<string, unknown> {
  return {
    embeds: [
      {
        title: clip(m.title || LABELS[m.kind], 256),
        ...(m.body.trim() ? { description: clip(m.body, 4096) } : {}),
        ...(m.url ? { url: m.url } : {}),
        color: COLORS[m.kind],
        timestamp: now.toISOString(),
        footer: { text: `Orrery · ${LABELS[m.kind]}` },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

/**
 * Any other service that takes a JSON POST. `text` is what chat apps with an incoming webhook show (Mattermost, Rocket.Chat,
 * Google Chat and the old Teams connectors read it); the other fields let automation tools (n8n, Zapier, Power Automate)
 * route on the notification.
 */
export function genericPayload(m: ChatMessage, now = new Date()): Record<string, unknown> {
  const label = LABELS[m.kind];
  const text = `${m.title || label}${m.body.trim() ? `\n\n${m.body}` : ''}${m.url ? `\n\n${m.url}` : ''}`;
  return { text: clip(text, 4000), title: m.title || label, body: m.body, url: m.url, event: m.kind, source: 'orrery', timestamp: now.toISOString() };
}

export function payloadFor(kind: ChatKind, m: ChatMessage): Record<string, unknown> {
  switch (kind) {
    case 'slack':
      return slackPayload(m);
    case 'teams':
      return teamsPayload(m);
    case 'discord':
      return discordPayload(m);
    default:
      return genericPayload(m);
  }
}

/** Absolute link of a notification: an https URL as is, an app path on the public URL. */
export function absoluteLink(link: string, publicUrl = config.publicUrl): string | undefined {
  if (/^https?:\/\//i.test(link)) {
    return link;
  }
  return publicUrl ? `${publicUrl}/#${link.startsWith('/') ? link : `/${link}`}` : undefined;
}

// ---------- channels ----------

export function chatChannels(): ChatChannel[] {
  return settings.get<ChatChannel[]>(KEY, []);
}

export function chatUrlSet(id: string): boolean {
  return secrets.has(urlKey(id));
}

const status = new Map<string, ChatStatus>();

export function chatStatus(id: string): ChatStatus {
  return status.get(id) ?? {};
}

/** The chat app a webhook URL belongs to, by its host; any other URL is a plain JSON webhook. */
export function chatKindForUrl(url: string): ChatKind {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'webhook';
  }
  if (host === 'hooks.slack.com') {
    return 'slack';
  }
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    return 'discord';
  }
  return /(^|\.)(logic\.azure\.com|powerplatform\.com|office\.com)$/.test(host) ? 'teams' : 'webhook';
}

/**
 * Makes sure a webhook URL kept elsewhere (the old per-automation webhook) is a channel that receives automation
 * notifications: an existing channel with the same URL is switched to them, otherwise one is added. True when something changed.
 */
export function adoptWebhook(name: string, url: string, event: ChatEvent = 'automation'): boolean {
  const channels = chatChannels();
  const existing = channels.find((c) => secrets.get(urlKey(c.id)) === url);
  if (existing) {
    if (existing.events.includes(event)) {
      return false;
    }
    settings.set(
      KEY,
      channels.map((c) => (c === existing ? { ...c, events: [...c.events, event] } : c)),
    );
    return true;
  }
  const id = randomUUID();
  secrets.set(urlKey(id), url);
  settings.set(KEY, [...channels, { id, name: name.slice(0, 100), kind: chatKindForUrl(url), events: [event], enabled: true } satisfies ChatChannel]);
  return true;
}

/** The enabled channels that picked release announcements. */
export function announcementChannels(): ChatChannel[] {
  return chatChannels().filter((c) => c.enabled && c.events.includes('release'));
}

/**
 * Posts a release announcement to every channel that picked it. Resolves when at least one took it (the ones that did not
 * are returned), and throws when none did or no channel picked it.
 */
export async function announce(m: Omit<ChatMessage, 'kind'>): Promise<{ posted: string[]; failed: { channel: string; error: string }[] }> {
  const channels = announcementChannels();
  if (!channels.length) {
    throw new Error('No team chat channel receives release announcements: pick "Release announcements" on a channel in Settings > Team chat.');
  }
  const results = await Promise.allSettled(channels.map((c) => sendToChannel(c, { ...m, kind: 'release' })));
  const posted = channels.filter((_, i) => results[i].status === 'fulfilled').map((c) => c.name);
  const failed = channels.flatMap((c, i) => {
    const r = results[i];
    return r.status === 'rejected' ? [{ channel: c.name, error: errorMessage(r.reason) }] : [];
  });
  if (!posted.length) {
    throw new Error(failed.map((f) => `${f.channel}: ${f.error}`).join('; '));
  }
  return { posted, failed };
}

/** Validates and saves the channels; `urls` holds new webhook URLs by channel id ('' removes one, the mask keeps it). */
export function saveChatChannels(input: unknown, urls: Record<string, string> = {}, mask = '********'): ChatChannel[] {
  if (!Array.isArray(input) || input.length > 50) {
    throw new Error('channels must be a list of at most 50');
  }
  const seen = new Set<string>();
  const channels = input.map((raw): ChatChannel => {
    const c = (raw ?? {}) as Partial<ChatChannel>;
    const id = typeof c.id === 'string' && /^[\w-]{1,64}$/.test(c.id) ? c.id : randomUUID();
    if (seen.has(id)) {
      throw new Error('two channels have the same id');
    }
    seen.add(id);
    const name = String(c.name ?? '')
      .trim()
      .slice(0, 100);
    if (!name) {
      throw new Error('every channel needs a name');
    }
    if (!CHAT_KINDS.includes(c.kind as ChatKind)) {
      throw new Error(`unknown chat app ${String(c.kind).slice(0, 20)}`);
    }
    const events = (Array.isArray(c.events) ? c.events : []).filter((e): e is ChatEvent => NOTIFICATION_KINDS.includes(e as ChatEvent));
    return { id, name, kind: c.kind as ChatKind, events: [...new Set(events)], enabled: c.enabled !== false };
  });
  for (const [id, url] of Object.entries(urls)) {
    if (url === mask || !seen.has(id)) {
      continue;
    }
    const u = String(url ?? '').trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u)) {
      throw new Error('a webhook URL must start with https://');
    }
    secrets.set(urlKey(id), u || undefined);
  }
  for (const old of chatChannels()) {
    if (!seen.has(old.id)) {
      secrets.set(urlKey(old.id), undefined);
      status.delete(old.id);
    }
  }
  settings.set(KEY, channels);
  return channels;
}

// ---------- delivery ----------

interface Delivery {
  ok: boolean;
  status: number;
  detail: string;
  retryMs?: number;
}

/** One POST of the payload, read the way each service documents its answer. */
async function post(kind: ChatKind, url: string, payload: unknown): Promise<Delivery> {
  // A Teams workflow set to "any user in my tenant" wants a Microsoft token instead of a signature in the URL.
  const auth = kind === 'teams' ? await flowAuthHeader(url) : undefined;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(kind === 'discord' ? { 'User-Agent': `DiscordBot (${config.publicUrl}, ${config.version})` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => '');
  let retryMs = res.status === 429 ? retryAfterMs(res.headers) : undefined;
  if (kind === 'discord' && res.status === 429 && retryMs === undefined) {
    // Discord: `retry_after`, "the number of seconds to wait before submitting another request".
    try {
      const seconds = Number((JSON.parse(text || '{}') as { retry_after?: unknown }).retry_after);
      retryMs = Number.isFinite(seconds) ? seconds * 1000 : undefined;
    } catch {
      retryMs = undefined;
    }
  }
  // Teams connectors answered 200 with this text instead of a 429.
  if (kind === 'teams' && res.ok && /returned HTTP error 429/i.test(text)) {
    return { ok: false, status: 429, detail: text.slice(0, 300), retryMs: 1000 };
  }
  return { ok: res.ok, status: res.status, detail: text.slice(0, 300), retryMs };
}

function describe(kind: ChatKind, d: Delivery): string {
  if (kind === 'discord' && d.status === 404) {
    return 'Discord no longer knows this webhook (404). Create a new webhook and paste its URL.';
  }
  if (kind === 'slack' && d.detail) {
    // Slack answers with an error code: invalid_payload, no_service, channel_is_archived, action_prohibited...
    return `Slack ${d.status}: ${d.detail}`;
  }
  if (d.status === 413 || /entity too large/i.test(d.detail)) {
    return 'Teams refused the message: it is larger than 28 KB.';
  }
  return `${APP_NAMES[kind]} ${d.status}${d.detail ? `: ${d.detail}` : ''}`;
}

const queues = new Map<string, Promise<unknown>>();
const lastSent = new Map<string, number>();

/** Posts the message to the channel, after the previous one, spaced as the service allows; retries once on 429. */
export function sendToChannel(channel: ChatChannel, m: ChatMessage): Promise<void> {
  const prev = queues.get(channel.id) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const url = secrets.get(urlKey(channel.id));
      if (!url) {
        throw new Error('No webhook URL is stored for this channel.');
      }
      const wait = (lastSent.get(channel.id) ?? 0) + SPACING_MS[channel.kind] - Date.now();
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
      const payload = payloadFor(channel.kind, m);
      let d = await post(channel.kind, url, payload);
      if (d.status === 429 && d.retryMs !== undefined && d.retryMs <= MAX_RETRY_WAIT_MS) {
        await new Promise((r) => setTimeout(r, d.retryMs));
        d = await post(channel.kind, url, payload);
      }
      lastSent.set(channel.id, Date.now());
      if (!d.ok) {
        const message = describe(channel.kind, d);
        status.set(channel.id, { ...chatStatus(channel.id), lastError: message, lastErrorAt: Date.now() });
        throw new Error(message);
      }
      status.set(channel.id, { lastOkAt: Date.now() });
    });
  queues.set(channel.id, next);
  return next.then(() => undefined);
}

/** Sends a test message to one channel and reports the outcome. */
export async function testChannel(id: string): Promise<void> {
  const channel = chatChannels().find((c) => c.id === id);
  if (!channel) {
    throw new Error('Save the channel first.');
  }
  await sendToChannel(channel, {
    kind: 'test',
    title: 'Orrery is connected',
    body: `Notifications you picked for "${channel.name}" will be posted here.`,
    url: absoluteLink('/settings/chat'),
  });
}

/** Forwards every app notification to the enabled channels that picked its kind. */
export function startChatNotifications(): void {
  bus.on('event', (e: AppEvent) => {
    if (e.topic !== 'notify') {
      return;
    }
    const n = e.data as { kind: NotificationKind; title: string; body: string; link: string; tag: string };
    // Browser self-tests stay in the browser.
    if (/^test-\d+$/.test(n.tag)) {
      return;
    }
    for (const channel of chatChannels().filter((c) => c.enabled && c.events.includes(n.kind))) {
      sendToChannel(channel, { kind: n.kind, title: n.title, body: n.body, url: absoluteLink(n.link) }).catch((err: unknown) =>
        console.warn(`Chat channel ${channel.name}: ${errorMessage(err)}`),
      );
    }
  });
}
