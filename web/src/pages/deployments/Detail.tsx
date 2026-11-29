import {
  CheckCircle2Icon,
  CircleXIcon,
  ClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitMergeIcon,
  RefreshCwIcon,
  RocketIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { post, timeAgo } from "../../api";
import { DeployStatus, Deployment, ENV_NAME, STATUS, Step, contributorRows } from "./shared";
import { AnnouncementEditor } from "./AnnouncementDialog";

export function DeploymentDetail({
  d,
  onChanged,
}: {
  d: Deployment;
  onChanged: (d: Deployment) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const act = async (
    name: string,
    fn: () => Promise<Deployment | undefined>,
  ): Promise<void> => {
    setBusy(name);
    setError(undefined);
    try {
      const next = await fn();
      if (next) {
        onChanged(next);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const order: DeployStatus[] = [
    "queued",
    "awaiting-approval",
    "ready-to-merge",
    "merged",
    "deployed",
  ];
  const at = order.indexOf(d.status);
  const failed = d.status === "failed";
  const finished =
    d.status === "deployed" ||
    d.status === "failed" ||
    d.status === "cancelled";
  const merge = (): void => {
    const bypass = !!d.warning;
    if (bypass && d.env !== "stg") {
      setError(`${d.warning} Production needs every approval.`);
      return;
    }
    const message = bypass
      ? `${d.warning}\n\nMerge anyway, bypassing the approvals?`
      : `Merge PR ${d.pr?.id} into ${d.env}? Argo CD then rolls out ${d.releaseTag}.`;
    if (confirm(message)) {
      void act("merge", () =>
        post<Deployment>(`/api/deploy/${d.id}/merge`, { bypass }),
      );
    }
  };
  return (
    <Card>
      <CardHeader className="flex flex-col gap-2">
        <CardTitle className="flex min-w-0 items-center gap-2">
          <RocketIcon className="size-5 shrink-0 text-primary" />
          <span className="truncate">
            {d.component} {d.releaseTag} to {ENV_NAME[d.env].toLowerCase()}
          </span>
        </CardTitle>
        <div className="flex w-full flex-wrap items-center gap-2">
          <Badge variant={STATUS[d.status].variant}>
            {STATUS[d.status].label}
          </Badge>
          {d.watched && (
            <Badge
              variant="outline"
              title="Started outside Orrery; tracked from its link"
            >
              <EyeIcon /> Watched
            </Badge>
          )}
          {d.bypassed && <Badge variant="warning">approvals bypassed</Badge>}
          <span className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            disabled={!!busy || finished}
            onClick={() =>
              void act("refresh", () =>
                post<Deployment>(`/api/deploy/${d.id}/refresh`),
              )
            }
          >
            {busy === "refresh" ? <Spinner /> : <RefreshCwIcon />} Refresh
          </Button>
          {!finished && (
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busy}
              onClick={() =>
                confirm(
                  "Stop tracking this deployment? The pipeline and PR are not changed.",
                ) &&
                void act("cancel", () =>
                  post<Deployment>(`/api/deploy/${d.id}/cancel`),
                )
              }
            >
              Stop tracking
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="text-sm text-muted-foreground">
          {d.workItemId ? `#${d.workItemId} ${d.workItemTitle ?? ""} · ` : ""}
          {d.previousTag ? `${ENV_NAME[d.env]} was ${d.previousTag} · ` : ""}
          {d.taskTag ? `task tag ${d.taskTag} · ` : ""}
          {d.watched ? (
            <>
              started outside Orrery {timeAgo(d.watched.startedAt)}, watched
              since {timeAgo(d.createdAt)}
            </>
          ) : (
            <>started {timeAgo(d.createdAt)}</>
          )}
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {d.error && (
          <Alert variant={failed ? "destructive" : "warning"}>
            <AlertDescription>{d.error}</AlertDescription>
          </Alert>
        )}
        <ol className="flex flex-col">
          <Step
            title="Release pipeline creates the GitOps pull request"
            done={at > 0}
            active={d.status === "queued"}
            failed={failed && at < 0 && !d.pr}
          >
            {d.runUrl && (
              <a
                href={d.runUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs"
              >
                Pipeline run {d.runId}{" "}
                <ExternalLinkIcon className="inline size-3" />
              </a>
            )}
            {d.watched?.from === "pr" && (
              <span className="text-xs text-muted-foreground">
                Started outside Orrery; watched from its pull request.
              </span>
            )}
          </Step>
          <Step
            title="Contributors approve the PR"
            done={d.approved || at >= 3}
            active={d.status === "awaiting-approval"}
          >
            {d.pr && (
              <>
                <a
                  href={d.pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs"
                >
                  PR {d.pr.id}: {d.pr.title}{" "}
                  <ExternalLinkIcon className="inline size-3" />
                </a>
                <ul className="flex flex-col gap-1">
                  {contributorRows(d.pr).map((c) => (
                    <li
                      key={c.name}
                      className="flex items-center gap-2 text-xs"
                      title={c.label}
                    >
                      {c.state === "approved" ? (
                        <CheckCircle2Icon
                          className="size-4 text-emerald-500"
                          aria-label="approved"
                        />
                      ) : c.state === "rejected" ? (
                        <CircleXIcon
                          className="size-4 text-destructive"
                          aria-label="rejected"
                        />
                      ) : (
                        <ClockIcon
                          className="size-4 text-amber-500"
                          aria-label="waiting"
                        />
                      )}
                      <span
                        className={cn(c.state === "waiting" && "font-medium")}
                      >
                        {c.name}
                      </span>
                      <span className="text-muted-foreground">{c.label}</span>
                    </li>
                  ))}
                  {contributorRows(d.pr).length === 0 && (
                    <li className="text-xs text-muted-foreground">
                      No contributors or reviewers yet (the changelog job lists
                      them).
                    </li>
                  )}
                </ul>
              </>
            )}
          </Step>
          <Step
            title="You merge the PR"
            done={at >= 3}
            active={d.status === "ready-to-merge"}
          >
            {(d.status === "awaiting-approval" ||
              d.status === "ready-to-merge") &&
              d.pr && (
                <div className="flex flex-wrap items-center gap-2">
                  {d.warning && (
                    <span className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-300">
                      <TriangleAlertIcon className="size-3.5" /> {d.warning}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant={d.warning ? "outline" : "default"}
                    disabled={!!busy || (!!d.warning && d.env !== "stg")}
                    onClick={merge}
                  >
                    {busy === "merge" ? <Spinner /> : <GitMergeIcon />}{" "}
                    {d.warning ? "Merge anyway" : "Merge"}
                  </Button>
                  <Button size="sm" variant="ghost" asChild>
                    <a
                      href={d.pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="no-underline hover:no-underline"
                    >
                      Open PR <ExternalLinkIcon />
                    </a>
                  </Button>
                </div>
              )}
          </Step>
          <Step
            title="Argo CD rolls out the new tag"
            done={d.status === "deployed"}
            active={d.status === "merged"}
            failed={failed && at < 0 && !!d.mergedAt}
          >
            {d.rollout && (
              <span className="text-xs text-muted-foreground">
                {d.rollout.method === "argocd"
                  ? "Argo CD"
                  : d.rollout.method === "datadog"
                    ? "Datadog"
                    : "No check"}
                : {d.rollout.detail} ({timeAgo(d.rollout.checkedAt)})
              </span>
            )}
            {d.argocd.map((a) => (
              <a
                key={a.service}
                href={a.url}
                target="_blank"
                rel="noreferrer"
                className="text-xs"
              >
                {a.service} in Argo CD{" "}
                <ExternalLinkIcon className="inline size-3" />
              </a>
            ))}
          </Step>
        </ol>
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Release announcement</h3>
          {d.watched && !d.announcement && (
            <p className="text-xs text-muted-foreground">
              Not sent automatically: whoever started this release may have
              announced it already. Send it from here if they did not.
            </p>
          )}
          <AnnouncementEditor d={d} onChanged={onChanged} />
        </section>
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">Activity</h3>
          {[...d.events].reverse().map((e, i) => (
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
              {new Date(e.at).toLocaleTimeString()} {e.text}
            </div>
          ))}
        </section>
      </CardContent>
    </Card>
  );
}
