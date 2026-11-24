import {
  CircleAlertIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  Trash2Icon,
  WorkflowIcon,
} from "lucide-react";
import { useState } from "react";
import { EmptyState, Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { del, post, put, timeAgo, useEvents, useLoad } from "../api";
import { StatusBadge } from "../components/RunPanel";
import { browserTimeZone, TimeZoneInput } from "../components/TimeZoneInput";
import type {
  Automation,
  McpStatus,
  RunSnapshot,
  SettingsView,
  Trigger,
} from "../types";

function describeTrigger(t: Trigger): string {
  if (t.type === "cron") {
    return `cron ${t.expr}${t.timezone ? ` (${t.timezone})` : ""}`;
  }
  if (t.type === "interval") {
    return `every ${t.minutes} min`;
  }
  return "manual";
}

const BLANK: Partial<Automation> = {
  name: "",
  enabled: true,
  trigger: { type: "cron", expr: "0 8 * * 1-5", timezone: browserTimeZone() },
  prompt: "",
  servers: [],
  writePolicy: "deny",
  timeoutMinutes: 30,
  concurrency: "skip",
};

function Editor({
  initial,
  onDone,
}: {
  initial: Partial<Automation>;
  onDone: () => void;
}) {
  const [a, setA] = useState<Partial<Automation>>(initial);
  const [error, setError] = useState<string>();
  const servers = useLoad<McpStatus[]>("/api/mcp");
  const settings = useLoad<SettingsView>("/api/settings");
  const set = (patch: Partial<Automation>): void => setA({ ...a, ...patch });
  const trigger = a.trigger ?? { type: "manual" };
  const save = async (): Promise<void> => {
    try {
      if (a.id) {
        await put(`/api/automations/${a.id}`, a);
      } else {
        await post("/api/automations", a);
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {a.id ? `Edit ${initial.name ?? ""}` : "New automation"}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input
              value={a.name ?? ""}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          <Field label="Trigger">
            <NativeSelect
              value={trigger.type}
              onChange={(e) => {
                const type = e.target.value;
                set({
                  trigger:
                    type === "cron"
                      ? {
                          type: "cron",
                          expr: "0 8 * * 1-5",
                          timezone: browserTimeZone(),
                        }
                      : type === "interval"
                        ? { type: "interval", minutes: 60 }
                        : { type: "manual" },
                });
              }}
            >
              <option value="cron">Schedule (cron)</option>
              <option value="interval">Every N minutes</option>
              <option value="manual">Manual only</option>
            </NativeSelect>
          </Field>
          {trigger.type === "cron" && (
            <>
              <Field label="Cron expression" hint="min hour day month weekday">
                <Input
                  className="font-mono"
                  value={trigger.expr}
                  onChange={(e) =>
                    set({ trigger: { ...trigger, expr: e.target.value } })
                  }
                />
              </Field>
              <Field label="Time zone">
                <TimeZoneInput
                  value={trigger.timezone ?? ""}
                  onChange={(timezone) =>
                    set({ trigger: { ...trigger, timezone } })
                  }
                />
              </Field>
            </>
          )}
          {trigger.type === "interval" && (
            <Field label="Minutes">
              <Input
                type="number"
                min={1}
                value={trigger.minutes}
                onChange={(e) =>
                  set({
                    trigger: {
                      type: "interval",
                      minutes: Number(e.target.value),
                    },
                  })
                }
              />
            </Field>
          )}
        </div>
        <Field
          label="Instructions"
          hint={`Variables: ${"{{date}} {{yesterday}} {{datetime}} {{lastRunAt}}"}`}
        >
          <Textarea
            rows={7}
            value={a.prompt ?? ""}
            onChange={(e) => set({ prompt: e.target.value })}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Agent (optional)">
            <NativeSelect
              value={a.agent ?? ""}
              onChange={(e) => set({ agent: e.target.value || undefined })}
            >
              <option value="">default</option>
              {settings.data?.agents.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Engine">
            <NativeSelect
              value={a.engine ?? ""}
              onChange={(e) => set({ engine: e.target.value || undefined })}
            >
              <option value="">default</option>
              {a.engine &&
                !settings.data?.engines.some((x) => x.id === a.engine) && (
                  <option value={a.engine}>{a.engine}</option>
                )}
              {settings.data?.engines.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="When the agent wants to change something">
            <NativeSelect
              value={a.writePolicy}
              onChange={(e) =>
                set({
                  writePolicy: e.target.value as Automation["writePolicy"],
                })
              }
            >
              <option value="deny">Deny (read-only run)</option>
              <option value="ask">Ask me (run waits)</option>
              <option value="allow">Allow</option>
            </NativeSelect>
          </Field>
          <Field label="Timeout (minutes)">
            <Input
              type="number"
              min={1}
              value={a.timeoutMinutes}
              onChange={(e) => set({ timeoutMinutes: Number(e.target.value) })}
            />
          </Field>
          <Field label="If still running at the next trigger">
            <NativeSelect
              value={a.concurrency}
              onChange={(e) =>
                set({
                  concurrency: e.target.value as Automation["concurrency"],
                })
              }
            >
              <option value="skip">Skip</option>
              <option value="queue">Run once after it finishes</option>
            </NativeSelect>
          </Field>
          <Field label="Notify webhook (Teams/Slack, optional)">
            <Input
              value={a.webhookUrl ?? ""}
              placeholder="https://..."
              onChange={(e) => set({ webhookUrl: e.target.value })}
            />
          </Field>
        </div>
        <Field label="MCP servers (none checked = all enabled servers)">
          <div className="flex flex-wrap gap-2">
            {servers.data?.map((s) => (
              <Label
                key={s.name}
                className="cursor-pointer rounded-full border bg-background px-3 py-1.5 text-xs font-normal hover:bg-accent has-[[data-state=checked]]:border-primary/50 has-[[data-state=checked]]:bg-primary/10"
              >
                <Checkbox
                  checked={(a.servers ?? []).includes(s.name)}
                  onCheckedChange={(v) =>
                    set({
                      servers:
                        v === true
                          ? [...(a.servers ?? []), s.name]
                          : (a.servers ?? []).filter((n) => n !== s.name),
                    })
                  }
                />
                {s.name}
              </Label>
            ))}
          </div>
        </Field>
        <Label className="cursor-pointer font-normal">
          <Switch
            checked={a.enabled ?? true}
            onCheckedChange={(enabled) => set({ enabled })}
          />{" "}
          Enabled
        </Label>
        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button onClick={() => void save()}>Save</Button>
        <Button variant="outline" onClick={onDone}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}

export function AutomationsPage({
  navigate,
}: {
  navigate: (p: string) => void;
}) {
  const list = useLoad<Automation[]>("/api/automations");
  const templates = useLoad<Partial<Automation>[]>("/api/automation-templates");
  const [editing, setEditing] = useState<Partial<Automation>>();
  useEvents("automation", () => list.reload());
  useEvents("run", (e) => {
    if (
      (e.data as { snapshot?: RunSnapshot }).snapshot?.kind === "automation"
    ) {
      list.reload();
    }
  });
  const done = (): void => {
    setEditing(undefined);
    list.reload();
  };
  return (
    <div className="page">
      <PageHeader
        title="Automations"
        description="An automation runs an agent with your instructions on a schedule, using your MCP servers. Results land in Runs (and an optional webhook)."
        actions={
          <>
            <NativeSelect
              className="w-52"
              value=""
              onChange={(e) => {
                const t = templates.data?.[Number(e.target.value)];
                if (t) {
                  setEditing({
                    ...t,
                    enabled: true,
                    trigger:
                      t.trigger?.type === "cron"
                        ? { ...t.trigger, timezone: browserTimeZone() }
                        : t.trigger,
                  });
                }
              }}
            >
              <option value="">+ From template...</option>
              {templates.data?.map((t, i) => (
                <option key={i} value={i}>
                  {t.name}
                </option>
              ))}
            </NativeSelect>
            <Button onClick={() => setEditing(BLANK)}>
              <PlusIcon /> New automation
            </Button>
          </>
        }
      />
      {editing && <Editor initial={editing} onDone={done} />}
      {list.data?.length === 0 ? (
        <EmptyState
          icon={<WorkflowIcon />}
          title="No automations yet."
          description="Start from a template or create a new automation."
        />
      ) : (
        <Card className="py-0">
          <Table className="text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead>Last run</TableHead>
                <TableHead>Next run</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data?.map((a) => (
                <TableRow key={a.id}>
                  <TableCell className="max-w-md">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{a.name}</span>{" "}
                      {!a.enabled && (
                        <Badge variant="secondary">disabled</Badge>
                      )}
                    </div>
                    {a.description && (
                      <div className="truncate text-xs text-muted-foreground">
                        {a.description}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {describeTrigger(a.trigger)}
                  </TableCell>
                  <TableCell>
                    {a.lastRunId ? (
                      <Button
                        variant="link"
                        size="xs"
                        className="h-auto px-0"
                        onClick={() => navigate(`/runs/${a.lastRunId}`)}
                      >
                        {timeAgo(a.lastRunAt)}{" "}
                        {a.lastStatus && <StatusBadge status={a.lastStatus} />}
                      </Button>
                    ) : (
                      <span className="text-muted-foreground">never</span>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {a.nextRunAt ? new Date(a.nextRunAt).toLocaleString() : ""}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        size="xs"
                        onClick={() =>
                          void post<RunSnapshot>(
                            `/api/automations/${a.id}/run`,
                          ).then((r) => r.id && navigate(`/runs/${r.id}`))
                        }
                      >
                        <PlayIcon /> Run now
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setEditing(a)}
                      >
                        <PencilIcon /> Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void put(`/api/automations/${a.id}`, {
                            ...a,
                            enabled: !a.enabled,
                          }).then(() => list.reload())
                        }
                      >
                        <PowerIcon /> {a.enabled ? "Disable" : "Enable"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Delete"
                        title="Delete"
                        className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        onClick={() =>
                          confirm(`Delete ${a.name}?`) &&
                          void del(`/api/automations/${a.id}`).then(() =>
                            list.reload(),
                          )
                        }
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
