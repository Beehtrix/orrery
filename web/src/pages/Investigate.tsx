import {
  ArrowLeftIcon,
  CircleAlertIcon,
  HistoryIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { post, timeAgo, useEvents, useLoad } from "../api";
import { backTarget } from "../nav";
import { Composer } from "../components/Composer";
import {
  EffortSelect,
  ModelSelect,
  rememberModel,
  useModelChoice,
} from "../components/ModelSelect";
import { usePastedImages } from "../components/PastedImages";
import { RunPanel, StatusBadge } from "../components/RunPanel";
import { ServersMenu } from "../components/ServersMenu";
import type { McpStatus, RunSnapshot, SettingsView } from "../types";

const PR_VARIANTS: Record<string, BadgeVariant> = {
  merged: "success",
  enqueued: "info",
  conflicts: "destructive",
  closed: "secondary",
  draft: "outline",
  open: "warning",
};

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
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const available = (servers.data ?? []).filter((s) => s.enabled);
  const chosen = selected ?? available.map((s) => s.name);

  // The chat agent opens app pages (app_open_page) for the person looking at that chat.
  useEvents('chat.navigate', (e) => {
    const d = e.data as { runId?: string; path?: string };
    if (runId && d.runId === runId && typeof d.path === 'string' && d.path.startsWith('/')) {
      navigate(d.path);
    }
  });

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const model = modelChoice.unavailable
        ? undefined
        : modelChoice.model || undefined;
      const effort = modelChoice.unavailable
        ? undefined
        : modelChoice.effort || undefined;
      const run = await post<RunSnapshot>("/api/chat", {
        message,
        images: pasted.payload(),
        servers: chosen,
        environment: environment || undefined,
        engine: engine || undefined,
        model,
        effort,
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
          <RunPanel
            id={runId}
            onOpenRun={(id) => navigate(`/investigate/${id}`)}
          />
        ) : (
          <div className="new-chat">
            <div className="flex flex-1 flex-col items-center justify-center gap-2 overflow-auto px-6 text-center">
              <h2 className="text-xl font-semibold">
                What do you want to ask?
              </h2>
              <p className="max-w-xl text-sm text-muted-foreground">
                Anything that is not about a specific story or bug: a framework
                question, a fix on your machine, or real data through your MCP
                servers (databases, logs, wikis, source control, work
                trackers...). Database servers are read-only.
              </p>
            </div>
            {error && (
              <div className="px-5 pt-3 *:mx-auto *:max-w-4xl">
                <Alert variant="destructive">
                  <CircleAlertIcon />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              </div>
            )}
            <div className="composer">
              <Composer
                value={message}
                onChange={setMessage}
                pasted={pasted}
                placeholder="e.g. Why did order 1234 fail in prd yesterday? Check the database and the logs. You can paste screenshots."
                onSend={() => void start()}
                sending={busy}
                minLines={2}
                autoFocus
                controls={
                  <>
                    <ServersMenu
                      servers={available}
                      chosen={chosen}
                      environment={environment}
                      onChange={(names, env) => {
                        setSelected(names);
                        setEnvironment(env);
                      }}
                    />
                    <NativeSelect
                      variant="ghost"
                      value={engine}
                      title="Engine"
                      aria-label="Engine"
                      onChange={(e) => setEngine(e.target.value)}
                    >
                      <option value="">
                        {defaultEngine?.label ??
                          settings.data?.engine.default ??
                          "copilot"}{" "}
                        (default)
                      </option>
                      {settings.data?.engines.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.label}
                        </option>
                      ))}
                    </NativeSelect>
                  </>
                }
                info={
                  !modelChoice.unavailable && (
                    <>
                      <ModelSelect variant="ghost" choice={modelChoice} />
                      <EffortSelect variant="ghost" choice={modelChoice} />
                    </>
                  )
                }
              />
            </div>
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
