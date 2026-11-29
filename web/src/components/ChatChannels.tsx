import {
  CheckCircle2Icon,
  CircleAlertIcon,
  MessageSquareIcon,
  PlusIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { SaveStatus, useAutoSave, useSaveStatusSlot } from "@/lib/autosave";
import { NOTIFICATION_KINDS, type NotificationKind } from "@/lib/notifications";

/** What a channel can pick: the app's notifications and the release announcements you edit before they go out. */
type ChatEvent = NotificationKind | "release";

const CHAT_EVENTS: { kind: ChatEvent; label: string; hint: string }[] = [
  ...NOTIFICATION_KINDS,
  {
    kind: "release",
    label: "Release announcements",
    hint: "The message of a release PR (Deployments), after you had the chance to edit it. Teams tags the people it names.",
  },
];
import { post, put, timeAgo, useLoad } from "../api";

type ChatKind = "slack" | "teams" | "discord" | "webhook";

interface ChatChannel {
  id: string;
  name: string;
  kind: ChatKind;
  events: ChatEvent[];
  enabled: boolean;
}

interface ChatChannelView extends ChatChannel {
  urlSet: boolean;
  status: { lastOkAt?: number; lastError?: string; lastErrorAt?: number };
}

interface ChatView {
  channels: ChatChannelView[];
  publicUrl: string;
}

/** Sent back for a stored webhook URL to keep it; '' deletes it. */
const MASK = "********";

/** How to get each app's webhook URL, from its documentation. */
const APPS: Record<
  ChatKind,
  { label: string; placeholder: string; setup: string }
> = {
  slack: {
    label: "Slack",
    placeholder: "https://hooks.slack.com/services/...",
    setup:
      "Create a Slack app, turn on Incoming Webhooks, add a webhook to your workspace and pick the channel, then copy the webhook URL. The webhook decides the channel, name and icon.",
  },
  teams: {
    label: "Microsoft Teams",
    placeholder: "https://...logic.azure.com/...",
    setup:
      'In Teams, create a workflow with the Workflows app from the "When a Teams webhook request is received" trigger (or a "Send webhook alerts to a channel" template), choose that anyone can trigger it, and copy its URL. Office 365 connector webhooks were retired in May 2026.',
  },
  discord: {
    label: "Discord",
    placeholder: "https://discord.com/api/webhooks/...",
    setup:
      "Create a webhook for the Discord channel and copy its URL. Mentions in the messages are turned off, so nothing pings anyone.",
  },
  webhook: {
    label: "Other webhook",
    placeholder: "https://...",
    setup:
      'For any other service that takes a JSON POST (Mattermost, Rocket.Chat, Google Chat, n8n, Zapier...). The body is { "text", "title", "body", "url", "event", "source": "orrery", "timestamp" }: chat apps show "text", automation tools can route on "event".',
  },
};

/** Notifications a new channel starts with. */
const DEFAULT_EVENTS: ChatEvent[] = [
  "prReady",
  "deployment",
  "flow",
  "automation",
];

function newChannel(kind: ChatKind): ChatChannel {
  return {
    id:
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `c${Date.now()}`,
    name: `${APPS[kind].label} channel`,
    kind,
    events: DEFAULT_EVENTS,
    enabled: true,
  };
}

/** Slack, Teams, Discord and other webhook channels that receive the app's notifications. */
export function ChatChannelSettings() {
  const view = useLoad<ChatView>("/api/team-chat/channels");
  const [channels, setChannels] = useState<ChatChannel[]>();
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [tests, setTests] = useState<
    Record<string, { busy?: boolean; ok?: boolean; message?: string }>
  >({});

  useEffect(() => {
    if (view.data && !channels) {
      setChannels(
        view.data.channels.map(({ urlSet: _u, status: _s, ...c }) => c),
      );
      setUrls(
        Object.fromEntries(
          view.data.channels.map((c) => [c.id, c.urlSet ? MASK : ""]),
        ),
      );
    }
  }, [view.data, channels]);

  const autosave = useAutoSave(
    channels,
    async (v) => {
      // URLs typed since the last save go with it; stored ones stay masked.
      const sent = Object.fromEntries(
        Object.entries(urls).filter(([id]) => v.some((c) => c.id === id)),
      );
      const next = await put<ChatView>("/api/team-chat/channels", {
        channels: v,
        urls: sent,
      });
      view.setData(next);
      setUrls((cur) =>
        Object.fromEntries(
          next.channels.map((c) => [
            c.id,
            cur[c.id] && cur[c.id] !== sent[c.id]
              ? cur[c.id]
              : c.urlSet
                ? MASK
                : "",
          ]),
        ),
      );
    },
    (v) =>
      v.some((c) => !c.name.trim())
        ? "every channel needs a name."
        : Object.values(urls).some(
              (u) => u && u !== MASK && !/^https:\/\//i.test(u.trim()),
            )
          ? "a webhook URL starts with https://."
          : undefined,
  );
  const inSlot = useSaveStatusSlot(autosave.state, autosave.message);

  if (view.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{view.error}</AlertDescription>
      </Alert>
    );
  }
  if (!channels || !view.data) {
    return <Spinner />;
  }

  const patch = (id: string, p: Partial<ChatChannel>): void =>
    setChannels(channels.map((c) => (c.id === id ? { ...c, ...p } : c)));
  const add = (kind: ChatKind): void => {
    const c = newChannel(kind);
    setChannels([...channels, c]);
    setUrls({ ...urls, [c.id]: "" });
  };
  const test = async (id: string): Promise<void> => {
    setTests({ ...tests, [id]: { busy: true } });
    try {
      // The URL typed a moment ago is saved first: the test posts to the stored one.
      await autosave.flush();
      const r = await post<{ ok: boolean; message: string }>(
        `/api/team-chat/channels/${encodeURIComponent(id)}/test`,
      );
      setTests((t) => ({ ...t, [id]: r }));
    } catch (e) {
      setTests((t) => ({
        ...t,
        [id]: { ok: false, message: (e as Error).message },
      }));
    }
    view.reload();
  };
  const localLinks = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(
    view.data.publicUrl,
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MessageSquareIcon className="size-4 text-muted-foreground" /> Team
          chat
        </CardTitle>
        <CardDescription>
          Post notifications (agents that need you, pull requests, deployments,
          flows, automations...) to Slack, Microsoft Teams, Discord or any
          service with a webhook. Messages are only sent: nothing has to reach
          this server from the outside.
        </CardDescription>
        <CardAction className="flex flex-wrap gap-2">
          {(Object.keys(APPS) as ChatKind[]).map((kind) => (
            <Button
              key={kind}
              variant="outline"
              size="sm"
              onClick={() => add(kind)}
            >
              <PlusIcon /> {APPS[kind].label}
            </Button>
          ))}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!inSlot && (
          <div className="flex justify-end">
            <SaveStatus state={autosave.state} message={autosave.message} />
          </div>
        )}
        {localLinks && channels.length > 0 && (
          <Alert variant="info">
            <AlertDescription>
              Links in the messages point to {view.data.publicUrl}, which only
              opens on this machine. Set PUBLIC_URL to the address your team
              uses to reach this app.
            </AlertDescription>
          </Alert>
        )}
        {channels.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No channel yet. Add one for the app your team uses.
          </p>
        )}
        {channels.map((c) => {
          const app = APPS[c.kind];
          const status = view.data?.channels.find((x) => x.id === c.id)?.status;
          const t = tests[c.id];
          const url = urls[c.id] ?? "";
          return (
            <div
              key={c.id}
              className="flex flex-col gap-4 rounded-lg border p-4"
            >
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Name">
                  <Input
                    value={c.name}
                    onChange={(e) => patch(c.id, { name: e.target.value })}
                  />
                </Field>
                <Field label="App">
                  <NativeSelect
                    value={c.kind}
                    onChange={(e) =>
                      patch(c.id, { kind: e.target.value as ChatKind })
                    }
                  >
                    {(Object.keys(APPS) as ChatKind[]).map((k) => (
                      <option key={k} value={k}>
                        {APPS[k].label}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
                <Field label="Posting">
                  <Label className="cursor-pointer pt-2 font-normal">
                    <Switch
                      checked={c.enabled}
                      onCheckedChange={(enabled) => patch(c.id, { enabled })}
                    />{" "}
                    {c.enabled ? "On" : "Paused"}
                  </Label>
                </Field>
              </div>
              <Field
                label="Webhook URL"
                hint={`${url === MASK ? "A URL is stored. " : url ? "Saved when you leave the field or send a test. " : ""}${app.setup}`}
              >
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={url}
                  placeholder={app.placeholder}
                  onChange={(e) => setUrls({ ...urls, [c.id]: e.target.value })}
                  onBlur={() => {
                    if (url && url !== MASK) {
                      void autosave.flush();
                    }
                  }}
                />
              </Field>
              <Field label="Notifications posted">
                <div className="grid gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3">
                  {CHAT_EVENTS.map((k) => (
                    <Label
                      key={k.kind}
                      className="cursor-pointer items-start font-normal"
                      title={k.hint}
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={c.events.includes(k.kind)}
                        onCheckedChange={(v) =>
                          patch(c.id, {
                            events:
                              v === true
                                ? [...c.events, k.kind]
                                : c.events.filter((x) => x !== k.kind),
                          })
                        }
                      />{" "}
                      {k.label}
                    </Label>
                  ))}
                </div>
              </Field>
              <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-3 text-sm">
                {t?.busy ? (
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <Spinner /> Sending a test...
                  </span>
                ) : t?.message ? (
                  <span
                    className={
                      t.ok
                        ? "flex items-center gap-2 text-emerald-600 dark:text-emerald-400"
                        : "flex items-start gap-2 text-destructive"
                    }
                  >
                    {t.ok ? (
                      <CheckCircle2Icon className="size-4 shrink-0" />
                    ) : (
                      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
                    )}
                    <span className="break-words">{t.message}</span>
                  </span>
                ) : status?.lastError ? (
                  <span className="flex items-start gap-2 text-destructive">
                    <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
                    <span className="break-words">
                      Last post failed {timeAgo(status.lastErrorAt)}:{" "}
                      {status.lastError}
                    </span>
                  </span>
                ) : status?.lastOkAt ? (
                  <span className="text-muted-foreground">
                    Last posted {timeAgo(status.lastOkAt)}.
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    Send a test to check the webhook.
                  </span>
                )}
                <div className="ml-auto flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!url || t?.busy}
                    onClick={() => void test(c.id)}
                  >
                    <SendIcon /> Send a test
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setChannels(channels.filter((x) => x.id !== c.id))
                    }
                    title="Remove this channel and its stored webhook URL"
                  >
                    <Trash2Icon /> Remove
                  </Button>
                </div>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
