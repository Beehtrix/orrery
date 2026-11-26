import {
  ExternalLinkIcon,
  GitPullRequestIcon,
  PlayIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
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
import { post, put, timeAgo, useEvents, useLoad } from "../api";

interface DependabotConfig {
  enabled: boolean;
  repos: string[];
  cron: string;
  area?: string;
}

interface DependabotPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: string;
  linked: boolean;
}

export interface DependabotView {
  config: DependabotConfig;
  repos: { name: string; url: string; github: boolean }[];
  areas: string[];
  lastCheckAt?: number;
  lastError?: string;
  lastLinkAt?: number;
  lastLinks: { repo: string; number: number; task: string; created: boolean }[];
  prs: DependabotPr[];
  nextRunAt?: number;
  running: boolean;
  working: boolean;
  pending: number;
  attention: boolean;
}

export function DependabotPage() {
  const view = useLoad<DependabotView>("/api/dependabot");
  useEvents("dependabot", () => view.reload());
  const [config, setConfig] = useState<DependabotConfig>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (view.data && !config) {
      setConfig(view.data.config);
    }
  }, [view.data, config]);

  const act = async (fn: () => Promise<DependabotView>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const v = await fn();
      view.setData(v);
      setConfig(v.config);
    } catch (e) {
      setError((e as Error).message);
      view.reload();
    } finally {
      setBusy(false);
    }
  };

  const d = view.data;
  const toggleRepo = (name: string, on: boolean): void =>
    config &&
    setConfig({
      ...config,
      repos: on
        ? [...config.repos, name]
        : config.repos.filter((r) => r !== name),
    });

  return (
    <div className="page flex flex-col gap-6">
      <PageHeader
        title="Dependabot"
        description="Every day, finds the open Dependabot pull requests of the selected repositories and creates one task per pull request, titled like it, under the Monitoring item of the active sprint (the sprint of Work items), then prefixes the pull request title with the task reference."
        actions={
          <div className="mt-10 flex gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act(() => post("/api/dependabot/check", { start: false }))
              }
            >
              <RefreshCwIcon /> Refresh
            </Button>
            <Button
              disabled={busy || d?.running || !d?.config.repos.length}
              onClick={() =>
                void act(() => post("/api/dependabot/check", { start: true }))
              }
            >
              <PlayIcon /> Run now
            </Button>
          </div>
        }
      />
      {(error || view.error) && (
        <Alert variant="destructive">
          <AlertDescription>{error ?? view.error}</AlertDescription>
        </Alert>
      )}
      {d?.lastError && (
        <Alert variant="destructive">
          <AlertDescription className="whitespace-pre-wrap">
            {d.lastError}
          </AlertDescription>
        </Alert>
      )}
      {config && d && (
        <Card>
          <CardHeader>
            <CardTitle>Repositories</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            {d.repos.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No repository yet. Add them in{" "}
                <a href="#/settings/repositories">Settings &gt; Repositories</a>
                .
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {d.repos.map((r) => (
                  <label
                    key={r.name}
                    className="flex items-center gap-2 text-sm"
                  >
                    <Checkbox
                      disabled={!r.github}
                      checked={config.repos.includes(r.name)}
                      onCheckedChange={(on) => toggleRepo(r.name, on === true)}
                    />
                    <span className="font-medium">{r.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {r.url}
                    </span>
                    {!r.github && <Badge variant="secondary">not GitHub</Badge>}
                  </label>
                ))}
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Schedule (cron)"
                hint="Default: every day at 08:00 (server time)."
              >
                <Input
                  className="font-mono"
                  value={config.cron}
                  onChange={(e) =>
                    setConfig({ ...config, cron: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Board"
                hint="Board whose active sprint holds the Monitoring item."
              >
                <NativeSelect
                  value={config.area ?? ""}
                  onChange={(e) =>
                    setConfig({ ...config, area: e.target.value || undefined })
                  }
                >
                  <option value="">Same as Work items</option>
                  {d.areas.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Switch
                checked={config.enabled}
                onCheckedChange={(enabled) => setConfig({ ...config, enabled })}
              />{" "}
              Run every day
            </label>
          </CardContent>
          <CardFooter className="gap-3">
            <Button
              disabled={busy}
              onClick={() =>
                void act(() => put("/api/dependabot/config", config))
              }
            >
              Save
            </Button>
            {d.nextRunAt && (
              <span className="text-xs text-muted-foreground">
                Next run {timeAgo(d.nextRunAt)}
              </span>
            )}
          </CardFooter>
        </Card>
      )}
      {d?.lastLinkAt && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">
            Last link {timeAgo(d.lastLinkAt)}:
          </span>
          {d.lastLinks.length === 0 && (
            <span className="text-muted-foreground">nothing linked</span>
          )}
          {d.lastLinks.map((l) => (
            <Badge
              key={`${l.repo}#${l.number}`}
              variant={l.created ? "success" : "secondary"}
            >
              {l.repo}#{l.number} → {l.task}
              {!l.created && " (existing)"}
            </Badge>
          ))}
        </div>
      )}
      <h2 className="text-lg font-semibold">
        Open Dependabot pull requests{" "}
        {d?.lastCheckAt && (
          <span className="text-xs font-normal text-muted-foreground">
            checked {timeAgo(d.lastCheckAt)}
          </span>
        )}
      </h2>
      {d && d.prs.length === 0 ? (
        <EmptyState
          icon={<GitPullRequestIcon />}
          title="No open Dependabot pull request"
          description="Select repositories above, then Refresh."
        />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Repository</TableHead>
              <TableHead>Pull request</TableHead>
              <TableHead>Opened</TableHead>
              <TableHead>Work item</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d?.prs.map((p) => (
              <TableRow key={`${p.repo}#${p.number}`}>
                <TableCell className="font-mono text-xs">{p.repo}</TableCell>
                <TableCell>
                  <a
                    href={p.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1"
                  >
                    #{p.number} {p.title}{" "}
                    <ExternalLinkIcon className="size-3" />
                  </a>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {timeAgo(Date.parse(p.createdAt))}
                </TableCell>
                <TableCell>
                  {p.linked ? (
                    <Badge variant="success">linked</Badge>
                  ) : (
                    <Badge variant="warning">to link</Badge>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
