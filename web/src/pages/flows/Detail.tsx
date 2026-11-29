import {
  ExternalLinkIcon,
  GitPullRequestIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RouteIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { api, del, post } from "../../api";
import { FLOW_STATUS, Flow } from "./shared";
import { Pipeline } from "./detail/Pipeline";
import { StepPanel } from "./detail/StepPanel";
import { EditFlowDialog } from "./detail/EditFlowDialog";

export function FlowDetail({
  flow,
  onChanged,
  navigate,
}: {
  flow: Flow;
  onChanged: (f: Flow) => void;
  navigate: (p: string) => void;
}) {
  const current = flow.steps.find(
    (s) => s.status !== "done" && s.status !== "skipped",
  );
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const step =
    flow.steps.find((s) => s.id === (selected ?? current?.id)) ??
    current ??
    flow.steps[flow.steps.length - 1];
  const done = flow.steps.filter(
    (s) => s.status === "done" || s.status === "skipped",
  ).length;
  const call = async (fn: () => Promise<Flow>): Promise<void> => {
    setError(undefined);
    try {
      onChanged(await fn());
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const live =
    flow.status === "running" ||
    flow.status === "attention" ||
    flow.status === "paused";
  const details = useRef<HTMLDivElement>(null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card className="gap-4">
        <CardHeader className="flex flex-row flex-wrap items-center gap-3">
          <CardTitle className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <RouteIcon className="size-5 text-primary" />
            <span className="truncate">{flow.name}</span>
            <Badge variant={FLOW_STATUS[flow.status].variant}>
              {FLOW_STATUS[flow.status].label}
            </Badge>
            <span className="text-xs font-normal text-muted-foreground">
              {done}/{flow.steps.length} steps
            </span>
          </CardTitle>
          {!flow.pr && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setEditing(true)}
            >
              <PencilIcon /> Edit
            </Button>
          )}
          {live && (
            <div className="flex gap-2">
              {flow.status === "paused" ? (
                <Button
                  size="sm"
                  onClick={() =>
                    void call(() => post<Flow>(`/api/flows/${flow.id}/resume`))
                  }
                >
                  <PlayIcon /> Resume
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void call(() => post<Flow>(`/api/flows/${flow.id}/pause`))
                  }
                >
                  <PauseIcon /> Pause
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  confirm("Stop this flow? Running agents are stopped.") &&
                  void call(() => post<Flow>(`/api/flows/${flow.id}/stop`))
                }
              >
                <SquareIcon /> Stop
              </Button>
            </div>
          )}
          {(flow.status === "stopped" || flow.status === "done") && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void call(() => post<Flow>(`/api/flows/${flow.id}/resume`))
                }
              >
                <PlayIcon /> Resume
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  confirm(
                    "Delete this flow? Its runs, pull requests and deployments stay.",
                  ) &&
                  void del(`/api/flows/${flow.id}`)
                    .then(() => navigate("/flows"))
                    .catch((e: Error) => setError(e.message))
                }
              >
                <Trash2Icon /> Delete
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <label
              className="flex items-center gap-2"
              title="Fix the review comments, push, and reply to each comment automatically"
            >
              <Switch
                checked={flow.autopilot}
                onCheckedChange={(v) =>
                  void call(() =>
                    api<Flow>("PATCH", `/api/flows/${flow.id}`, {
                      autopilot: v,
                    }),
                  )
                }
              />{" "}
              Auto-pilot
            </label>
            <label
              className="flex items-center gap-2"
              title="Merge when approved, checks green and no unresolved thread"
            >
              <Switch
                checked={flow.autoMerge}
                onCheckedChange={(v) =>
                  void call(() =>
                    api<Flow>("PATCH", `/api/flows/${flow.id}`, {
                      autoMerge: v,
                    }),
                  )
                }
              />{" "}
              Auto-merge
            </label>
            {flow.model && (
              <span className="text-xs text-muted-foreground">
                Model: {flow.model}
              </span>
            )}
            {flow.pr ? (
              <a
                href={flow.pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                <GitPullRequestIcon className="size-3" /> Pull request opened
                outside Orrery ({flow.pr.repo.name}){" "}
                <ExternalLinkIcon className="size-3" />
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                {flow.prMode === "single"
                  ? `One pull request for the story (branch #${flow.story.id})`
                  : "A pull request per task"}
              </span>
            )}
            {!flow.pr && flow.story.url && (
              <a
                href={flow.story.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                Story #{flow.story.id} <ExternalLinkIcon className="size-3" />
              </a>
            )}
          </div>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Pipeline
            flow={flow}
            selected={step?.id}
            onSelect={(id) => {
              setSelected(id);
              // The details are below the pipeline, often out of view.
              requestAnimationFrame(() =>
                details.current?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                }),
              );
            }}
          />
        </CardContent>
      </Card>
      <div ref={details} className="scroll-mt-4">
        {step && (
          <StepPanel
            key={step.id}
            flow={flow}
            step={step}
            onChanged={onChanged}
            navigate={navigate}
          />
        )}
      </div>
      <EditFlowDialog
        flow={flow}
        open={editing}
        onClose={() => setEditing(false)}
        onSaved={onChanged}
      />
      <Card className="gap-2">
        <CardHeader>
          <CardTitle className="text-sm">Activity</CardTitle>
        </CardHeader>
        <CardContent className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          {[...flow.events].reverse().map((e, i) => (
            <div
              key={i}
              className={cn(
                "text-xs",
                e.level === "error"
                  ? "text-destructive"
                  : e.level === "warn"
                    ? "text-amber-600 dark:text-amber-300"
                    : "text-muted-foreground",
              )}
            >
              {new Date(e.at).toLocaleString()} {e.text}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
