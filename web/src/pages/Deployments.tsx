import {
  BellIcon,
  EyeIcon,
  PlusIcon,
  RocketIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { timeAgo, useEvents, useLoad } from "../api";
import { RELEASE_LINK } from "../components/WatchRelease";
import { DeployMode, Deployment, STATUS } from "./deployments/shared";
import { DeployDialog } from "./deployments/DeployDialog";
import { DeploymentDetail } from "./deployments/Detail";

export function DeploymentsPage({
  deploymentId,
  navigate,
}: {
  deploymentId?: string;
  navigate: (p: string) => void;
}) {
  const list = useLoad<{ items: Deployment[] }>("/api/deploy");
  useEvents("deploy", (e) => {
    if (e.topic === "deploy") {
      list.reload();
    }
  });
  const items = list.data?.items ?? [];
  const selected = items.find((d) => d.id === deploymentId) ?? items[0];
  const canNotify =
    typeof Notification !== "undefined" &&
    Notification.permission === "default";
  const [dialog, setDialog] = useState<{ mode: DeployMode; url?: string }>();
  const open = (mode: DeployMode, url?: string): void =>
    setDialog({ mode, url });

  // Pasting a release link anywhere on the page (outside a field) opens it in watch mode.
  useEffect(() => {
    if (dialog) {
      return;
    }
    const onPaste = (e: ClipboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) {
        return;
      }
      const text = e.clipboardData?.getData("text")?.trim() ?? "";
      if (RELEASE_LINK.test(text)) {
        e.preventDefault();
        open("watch", text);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [dialog]);

  const newButton = (
    <Button onClick={() => open("start")}>
      <PlusIcon /> New deployment
    </Button>
  );
  return (
    <div className="page">
      <PageHeader
        title="Deployments"
        description="Releases of GitOps components to staging and production, from the release pipeline to the rollout: started here, or watched from their link."
        actions={
          <>
            {canNotify && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  void Notification.requestPermission().then(() =>
                    list.reload(),
                  )
                }
              >
                <BellIcon /> Enable notifications
              </Button>
            )}
            {newButton}
          </>
        }
      />
      {dialog && (
        <DeployDialog
          picking
          env="stg"
          mode={dialog.mode}
          watchUrl={dialog.url}
          onModeChange={(mode) => setDialog({ ...dialog, mode })}
          onClose={() => setDialog(undefined)}
          navigate={navigate}
        />
      )}
      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error}</AlertDescription>
        </Alert>
      )}
      {list.loading && !list.data && <Spinner />}
      {list.data && items.length === 0 && (
        <EmptyState
          icon={<RocketIcon />}
          title="No deployments yet"
          description="Start a release and pick the task or user story it ships, or watch one someone else started from its pipeline run or pull request link (New deployment, Watch a release, or paste the link on this page)."
          action={newButton}
        />
      )}
      {items.length > 0 && (
        <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
          <Card className="h-fit gap-0 overflow-hidden py-0">
            {items.map((d) => (
              <button
                key={d.id}
                type="button"
                data-slot="deployment-row"
                className={cn(
                  "flex w-full cursor-pointer flex-col items-stretch gap-1 border-b px-4 py-3 text-left text-sm last:border-b-0 hover:bg-muted/40",
                  selected?.id === d.id && "bg-muted/60",
                )}
                onClick={() => navigate(`/deployments/${d.id}`)}
              >
                <div className="flex items-center gap-2">
                  <span className="flex-1 truncate font-medium">
                    {d.component} {d.releaseTag}
                  </span>
                  <Badge variant="outline">{d.env}</Badge>
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant={STATUS[d.status].variant}>
                    {STATUS[d.status].label}
                  </Badge>
                  {d.watched && (
                    <EyeIcon
                      className="size-3.5 shrink-0"
                      aria-label="Watched: started outside Orrery"
                    />
                  )}
                  <span className="truncate">
                    {d.workItemId ? `#${d.workItemId}` : ""}
                  </span>
                  <span className="ml-auto shrink-0">
                    {timeAgo(d.createdAt)}
                  </span>
                </div>
              </button>
            ))}
          </Card>
          {selected && (
            <DeploymentDetail d={selected} onChanged={() => list.reload()} />
          )}
        </div>
      )}
    </div>
  );
}
