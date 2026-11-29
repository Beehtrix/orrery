import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  EyeIcon,
  GitMergeIcon,
  RotateCcwIcon,
  SkipForwardIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { post, timeAgo } from "../../../api";
import { Flow, FlowStep, ProgressList, STEP_STYLE, StepIcon, inMergeQueue, stepLabel } from "../shared";
import { FindingsDecision } from "./FindingsDecision";

export function StepPanel({
  flow,
  step,
  onChanged,
  navigate,
}: {
  flow: Flow;
  step: FlowStep;
  onChanged: (f: Flow) => void;
  navigate: (p: string) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [prUrl, setPrUrl] = useState("");
  const act = async (action: string, value?: string): Promise<void> => {
    setBusy(action);
    setError(undefined);
    try {
      onChanged(
        await post<Flow>(
          `/api/flows/${flow.id}/steps/${step.id}/${action}`,
          value !== undefined ? { value } : {},
        ),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const active =
    step.status === "running" ||
    step.status === "waiting" ||
    step.status === "attention" ||
    step.status === "failed";
  const prStep =
    step.kind === "implement" ||
    step.kind === "pr-review" ||
    step.kind === "merge";
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <span
            className={cn(
              "flex size-7 items-center justify-center rounded-full border-2",
              STEP_STYLE[step.status].ring,
            )}
          >
            <StepIcon status={step.status} className="size-3.5" />
          </span>
          {step.title}
          <Badge variant="outline">{stepLabel(step)}</Badge>
          {(() => {
            const working = [...step.runs]
              .reverse()
              .find(
                (r) =>
                  !["done", "failed", "stopped", "idle", "unknown"].includes(
                    r.status,
                  ),
              );
            return (
              working && (
                <Button
                  size="sm"
                  className="ml-auto"
                  data-slot="watch-live"
                  onClick={() => navigate(`/runs/${working.id}`)}
                >
                  <EyeIcon /> Watch the agent live
                </Button>
              )
            );
          })()}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {step.detail && <p>{step.detail}</p>}
        {step.progress &&
          (step.status === "waiting" || step.status === "running") && (
            <ProgressList progress={step.progress} />
          )}
        {step.error && (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription>{step.error}</AlertDescription>
          </Alert>
        )}
        {step.kind === "technical-test" &&
          step.status === "attention" &&
          !!step.state?.findings?.length && (
            <FindingsDecision
              key={step.id}
              flow={flow}
              step={step}
              findings={step.state.findings}
              onChanged={onChanged}
            />
          )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {step.startedAt && <span>Started {timeAgo(step.startedAt)}</span>}
          {step.taskId !== undefined && flow.workItemUrls?.[step.taskId] && (
            <a
              href={flow.workItemUrls[step.taskId]}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1"
            >
              {step.taskId === flow.story.id ? "Story" : "Task"} #{step.taskId}{" "}
              <ExternalLinkIcon className="size-3" />
            </a>
          )}
          {step.endedAt && <span>Ended {timeAgo(step.endedAt)}</span>}
          {step.prUrl && (
            <a
              href={step.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1"
            >
              Pull request <ExternalLinkIcon className="size-3" />
            </a>
          )}
          {step.deploymentIds?.map((id) => (
            <Button
              key={id}
              variant="link"
              size="xs"
              className="h-auto p-0 text-xs"
              onClick={() => navigate(`/deployments/${id}`)}
            >
              Deployment
            </Button>
          ))}
        </div>
        {step.runs.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              Agent runs
            </span>
            {step.runs.map((r) => (
              <button
                key={r.id}
                type="button"
                data-slot="flow-run"
                className="flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted/50"
                onClick={() => navigate(`/runs/${r.id}`)}
              >
                <Badge variant="secondary">{r.kind}</Badge>
                <span className="min-w-0 flex-1 truncate">{r.title}</span>
                <span className="text-muted-foreground">
                  {r.progress ?? r.status}
                </span>
                <ExternalLinkIcon className="size-3" />
              </button>
            ))}
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          {step.kind === "merge" &&
            step.prUrl &&
            step.status === "waiting" &&
            !inMergeQueue(step) && (
              <Button
                size="sm"
                disabled={!!busy}
                onClick={() =>
                  confirm("Merge this pull request now?") && void act("merge")
                }
              >
                {busy === "merge" ? <Spinner /> : <GitMergeIcon />} Merge
              </Button>
            )}
          {(step.status === "waiting" ||
            step.status === "attention" ||
            step.status === "failed") &&
            !inMergeQueue(step) && (
              <Button
                size="sm"
                variant={step.kind === "approval" ? "default" : "outline"}
                disabled={!!busy}
                onClick={() => void act("continue")}
              >
                <CheckCircle2Icon />{" "}
                {step.kind === "approval" ? "Continue" : "Mark done"}
              </Button>
            )}
          {(step.status === "attention" ||
            step.status === "failed" ||
            step.status === "done" ||
            step.status === "skipped") && (
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() =>
                confirm(`Run "${step.title}" again?`) && void act("retry")
              }
            >
              <RotateCcwIcon /> Retry
            </Button>
          )}
          {step.status !== "done" && step.status !== "skipped" && (
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() =>
                confirm(
                  `Skip "${step.title}"?${active ? " Its running agent is stopped." : ""}`,
                ) && void act("skip")
              }
            >
              <SkipForwardIcon /> Skip
            </Button>
          )}
          {step.status === "pending" && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() =>
                confirm(`Remove "${step.title}" from the flow?`) &&
                void act("remove")
              }
            >
              <Trash2Icon /> Remove
            </Button>
          )}
        </div>
        {prStep &&
          !flow.pr &&
          step.status !== "done" &&
          step.status !== "skipped" && (
            <div className="flex gap-2">
              <Input
                className="h-8"
                placeholder="Pull request URL (to use an existing PR)"
                value={prUrl}
                onChange={(e) => setPrUrl(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!prUrl.trim() || !!busy}
                onClick={() =>
                  void act("set-pr", prUrl.trim()).then(() => setPrUrl(""))
                }
              >
                Set PR
              </Button>
            </div>
          )}
      </CardContent>
    </Card>
  );
}
