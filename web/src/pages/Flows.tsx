import { GitPullRequestIcon, RouteIcon } from "lucide-react";
import { useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { timeAgo, useEvents, useLoad } from "../api";
import { FLOW_STATUS, Flow, Templates } from "./flows/shared";
import { WatchPrDialog } from "./flows/Dialogs";
import { FlowDetail } from "./flows/Detail";
import { TemplateEditor } from "./flows/TemplateEditor";

export function FlowsPage({
  flowId,
  navigate,
}: {
  flowId?: string;
  navigate: (p: string) => void;
}) {
  const list = useLoad<Flow[]>("/api/flows");
  const templates = useLoad<Templates>("/api/flows/templates");
  useEvents("flow", (e) => {
    if (e.topic === "flow") {
      list.reload();
    }
  });
  useEvents("run", () => list.reload());
  const items = list.data ?? [];
  const selected = items.find((f) => f.id === flowId) ?? items[0];
  const [watching, setWatching] = useState(false);
  return (
    <div className="page">
      <PageHeader
        title="Flows"
        description="Tasks of a story run one after the other, from implementation to staging, step by step. Start one from a story on the Work items page, or watch a pull request opened outside Orrery."
        actions={
          <Button
            variant="outline"
            onClick={() => setWatching(true)}
            title="Fix checks, conflicts and comments of an existing pull request until it is ready to merge"
          >
            <GitPullRequestIcon /> Watch a pull request
          </Button>
        }
      />
      <WatchPrDialog
        open={watching}
        onClose={() => setWatching(false)}
        navigate={navigate}
      />
      <Tabs defaultValue="flows" className="gap-4">
        <TabsList>
          <TabsTrigger value="flows">Flows</TabsTrigger>
          <TabsTrigger value="templates">Templates</TabsTrigger>
        </TabsList>
        <TabsContent value="flows">
          {list.error && (
            <Alert variant="destructive">
              <AlertDescription>{list.error}</AlertDescription>
            </Alert>
          )}
          {list.data && items.length === 0 && (
            <EmptyState
              icon={<RouteIcon />}
              title="No flows yet"
              description="On Work items, click Flow on a story."
              action={
                <Button onClick={() => navigate("/workitems")}>
                  Go to work items
                </Button>
              }
            />
          )}
          {items.length > 0 && (
            <div className="grid gap-4 xl:grid-cols-[300px_minmax(0,1fr)]">
              <Card className="h-fit gap-0 overflow-hidden py-0">
                {items.map((f) => {
                  const done = f.steps.filter(
                    (s) => s.status === "done" || s.status === "skipped",
                  ).length;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      data-slot="flow-row"
                      className={cn(
                        "flex w-full cursor-pointer flex-col items-stretch gap-1.5 border-b px-4 py-3 text-left text-sm last:border-b-0 hover:bg-muted/40",
                        selected?.id === f.id && "bg-muted/60",
                      )}
                      onClick={() => navigate(`/flows/${f.id}`)}
                    >
                      <span className="truncate font-medium">{f.name}</span>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={FLOW_STATUS[f.status].variant}>
                          {FLOW_STATUS[f.status].label}
                        </Badge>
                        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <span
                            className="block h-full rounded-full bg-emerald-500"
                            style={{
                              width: `${(done / Math.max(1, f.steps.length)) * 100}%`,
                            }}
                          />
                        </span>
                        <span>
                          {done}/{f.steps.length}
                        </span>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {timeAgo(f.createdAt)}
                      </span>
                    </button>
                  );
                })}
              </Card>
              {selected && (
                <FlowDetail
                  flow={selected}
                  onChanged={() => list.reload()}
                  navigate={navigate}
                />
              )}
            </div>
          )}
        </TabsContent>
        <TabsContent value="templates">
          {templates.data && (
            <TemplateEditor
              data={templates.data}
              onSaved={() => templates.reload()}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
