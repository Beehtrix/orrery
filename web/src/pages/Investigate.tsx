import {
  ArrowLeftIcon,
  CircleAlertIcon,
  HistoryIcon,
  MessageSquareIcon,
  SendIcon,
  ServerIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState, Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { post, timeAgo, useEvents, useLoad } from "../api";
import { backTarget } from "../nav";
import {
  ModelSelect,
  rememberModel,
  useModelChoice,
} from "../components/ModelSelect";
import { PastedImageStrip, usePastedImages } from "../components/PastedImages";
import { RunPanel, StatusBadge } from "../components/RunPanel";
import type { McpStatus, RunSnapshot, SettingsView } from "../types";

const ENV_VARIANTS: Record<string, BadgeVariant> = {
  prd: "destructive",
  stg: "warning",
  dev: "success",
};

const PR_VARIANTS: Record<string, BadgeVariant> = {
  merged: "success",
  enqueued: "info",
  conflicts: "destructive",
  closed: "secondary",
  draft: "outline",
  open: "warning",
};

const ENVIRONMENTS = [
  { value: "", label: "All environments" },
  { value: "dev", label: "dev" },
  { value: "stg", label: "stg" },
  { value: "prd", label: "prd" },
  { value: "local", label: "local" },
];

export function InvestigatePage({
  runId,
  navigate,
}: {
  runId?: string;
  navigate: (path: string) => void;
}) {
  const servers = useLoad<McpStatus[]>("/api/mcp");
  const settings = useLoad<SettingsView>("/api/settings");
  const [environment, setEnvironment] = useState("");
  const [selected, setSelected] = useState<string[]>();
  const [engine, setEngine] = useState<string>("");
  const modelChoice = useModelChoice("chat", engine);
  const defaultEngine = settings.data?.engines.find(
    (e) => e.id === settings.data?.engine.default,
  );
  const [message, setMessage] = useState("");
  const pasted = usePastedImages();
  const canSend = !!message.trim() || pasted.images.length > 0;
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const available = (servers.data ?? []).filter(
    (s) =>
      s.enabled &&
      (!environment || s.envTag === "none" || s.envTag === environment),
  );
  useEffect(() => {
    setSelected(undefined);
  }, [environment]);
  const chosen = selected ?? available.map((s) => s.name);

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const model = modelChoice.unavailable
        ? undefined
        : modelChoice.model || undefined;
      const run = await post<RunSnapshot>("/api/chat", {
        message,
        images: pasted.payload(),
        servers: chosen,
        environment: environment || undefined,
        engine: engine || undefined,
        model,
      });
      if (model) {
        rememberModel("chat", model);
      }
      setMessage("");
      pasted.clear();
      navigate(`/investigate/${run.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-layout">
      <section className="chat-main">
        {runId ? (
          <RunPanel id={runId} />
        ) : (
          <div className="new-chat">
            <PageHeader
              title="What do you want to ask?"
              description="Anything that is not about a specific story or bug: a framework question, a fix on your machine, or real data through your MCP servers (databases, logs, wikis, source control, work trackers...). Database servers are read-only."
            />
            <Card>
              <CardContent className="flex flex-col gap-5">
                <div className="flex flex-wrap gap-4">
                  <Field label="Environment">
                    <NativeSelect
                      className="w-48"
                      value={environment}
                      onChange={(e) => setEnvironment(e.target.value)}
                    >
                      {ENVIRONMENTS.map((e) => (
                        <option key={e.value} value={e.value}>
                          {e.label}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field label="Engine">
                    <NativeSelect
                      className="w-56"
                      value={engine}
                      onChange={(e) => setEngine(e.target.value)}
                    >
                      <option value="">
                        default (
                        {defaultEngine?.label ??
                          settings.data?.engine.default ??
                          "copilot"}
                        )
                      </option>
                      {settings.data?.engines.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.label}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  {!modelChoice.unavailable && (
                    <Field label="Model">
                      <ModelSelect className="w-80" choice={modelChoice} />
                    </Field>
                  )}
                </div>
                <Field label="MCP servers">
                  <div className="flex flex-wrap gap-2">
                    {available.map((s) => (
                      <Label
                        key={s.name}
                        title={s.error ?? s.state}
                        className={cn(
                          "cursor-pointer rounded-full border bg-background px-3 py-1.5 text-xs font-normal hover:bg-accent has-[[data-state=checked]]:border-primary/50 has-[[data-state=checked]]:bg-primary/10",
                          s.state !== "connected" && "opacity-60",
                        )}
                      >
                        <Checkbox
                          checked={chosen.includes(s.name)}
                          onCheckedChange={(v) =>
                            setSelected(
                              v === true
                                ? [...chosen, s.name]
                                : chosen.filter((n) => n !== s.name),
                            )
                          }
                        />
                        {s.name}{" "}
                        <Badge variant={ENV_VARIANTS[s.envTag] ?? "secondary"}>
                          {s.envTag}
                        </Badge>
                      </Label>
                    ))}
                    {available.length === 0 && (
                      <span className="flex items-center gap-2 text-sm text-muted-foreground">
                        <ServerIcon className="size-4" /> No MCP servers for
                        this environment yet.
                      </span>
                    )}
                  </div>
                </Field>
                <Textarea
                  rows={5}
                  value={message}
                  placeholder="e.g. Why did fulfillment request 1234 fail in prd yesterday? Check the database and Datadog logs. You can paste screenshots."
                  onChange={(e) => setMessage(e.target.value)}
                  onPaste={pasted.onPaste}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && canSend) {
                      e.preventDefault();
                      void start();
                    }
                  }}
                />
                <PastedImageStrip
                  images={pasted.images}
                  onRemove={pasted.remove}
                />
                {pasted.error && (
                  <span className="text-xs text-destructive">
                    {pasted.error}
                  </span>
                )}
                {error && (
                  <Alert variant="destructive">
                    <CircleAlertIcon />
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}
                <div className="flex justify-end">
                  <Button
                    disabled={!canSend || busy}
                    onClick={() => void start()}
                  >
                    <SendIcon /> {busy ? "Starting..." : "Ask"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </section>
    </div>
  );
}

export function RunsPage({
  runId,
  navigate,
}: {
  runId?: string;
  navigate: (path: string) => void;
}) {
  const [kind, setKind] = useState("");
  const list = useLoad<RunSnapshot[]>(
    `/api/runs?limit=200${kind ? `&kind=${kind}` : ""}`,
    [kind],
  );
  useEvents("run", () => list.reload());
  const [prLabels, setPrLabels] = useState<Record<string, string>>({});
  const prUrls = [
    ...new Set(
      (list.data ?? [])
        .map((r) => r.meta.prUrl)
        .filter((u): u is string => !!u),
    ),
  ].join("\n");
  useEffect(() => {
    if (!prUrls) {
      return;
    }
    const load = (): void => {
      post<Record<string, string>>("/api/pr-labels", {
        urls: prUrls.split("\n"),
      })
        .then(setPrLabels)
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, [prUrls]);
  if (runId) {
    const back = backTarget({ path: "/runs", label: "All runs" });
    return (
      <div className="page full flex flex-col gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => back.go(navigate)}
        >
          <ArrowLeftIcon /> {back.label}
        </Button>
        <RunPanel id={runId} onOpenRun={(id) => navigate(`/runs/${id}`)} />
      </div>
    );
  }
  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title="Runs"
        description="Every agent run: investigations, implementations, subtasks, tests and automations."
        actions={
          <NativeSelect
            className="w-44"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="">All kinds</option>
            {["chat", "implement", "subtask", "test", "automation"].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </NativeSelect>
        }
      />
      {list.data?.length === 0 ? (
        <EmptyState
          icon={<HistoryIcon />}
          title="No runs yet"
          description="Runs appear here once an agent starts working."
        />
      ) : (
        <Card className="py-0">
          <Table className="text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>Title</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data?.map((r) => (
                <TableRow
                  key={r.id}
                  onClick={() =>
                    navigate(
                      r.kind === "chat"
                        ? `/investigate/${r.id}`
                        : `/runs/${r.id}`,
                    )
                  }
                  className="cursor-pointer"
                >
                  <TableCell className="max-w-md truncate font-medium">
                    {r.kind === "chat" && (
                      <MessageSquareIcon className="mr-2 inline size-3.5 text-muted-foreground" />
                    )}
                    {r.title}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {r.kind}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <StatusBadge status={r.status} />
                      {r.question && <Badge variant="warning">?</Badge>}
                    </div>
                  </TableCell>
                  <TableCell className="max-w-sm truncate text-xs">
                    <div className="flex items-center gap-2">
                      {r.meta.prUrl && prLabels[r.meta.prUrl] && (
                        <a
                          href={r.meta.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          title={r.meta.prUrl}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Badge
                            variant={
                              PR_VARIANTS[prLabels[r.meta.prUrl]] ?? "secondary"
                            }
                          >
                            {prLabels[r.meta.prUrl]}
                          </Badge>
                        </a>
                      )}
                      <span className="truncate">
                        {r.meta.outcome ??
                          (r.meta.prUrl
                            ? prLabels[r.meta.prUrl]
                              ? ""
                              : "PR opened"
                            : r.meta.error
                              ? r.meta.error.slice(0, 80)
                              : "")}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {timeAgo(r.updatedAt)}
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
