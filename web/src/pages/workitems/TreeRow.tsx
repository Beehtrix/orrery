import {
  ChevronDownIcon,
  ChevronRightIcon,
  ListTreeIcon,
  RouteIcon,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, itemRef } from "@/lib/utils";
import { post } from "../../api";
import { StatusBadge } from "../../components/RunPanel";
import { ReleaseBadge } from "../../components/ReleaseBadge";
import type { RunSnapshot } from "../../types";
import { ALL_TASK_ACTIONS, FLOW_LABEL, Node, RowContext, countTasks, isDone, isNotStarted, typeStyle } from "./shared";
import { AssigneeSelect, CopyMenu, StateSelect } from "./Selects";
import { StoryTestMenu, SubtaskDialog, TaskActionBar } from "./Actions";

export function TreeRow({
  node,
  depth,
  ctx,
}: {
  node: Node;
  depth: number;
  ctx: RowContext;
}) {
  const { item } = node;
  const style = typeStyle(item.type);
  const open = ctx.expanded.has(item.id);
  const hasChildren = node.children.length > 0;
  const isTask = item.type.toLowerCase() === "task";
  const actions = item.actions ?? ALL_TASK_ACTIONS;
  const progress = hasChildren ? countTasks(node) : undefined;
  const itemRuns = ctx.runsFor(item.id);
  const [subtasking, setSubtasking] = useState(false);
  const act = async (url: string, body: unknown): Promise<void> => {
    try {
      const run = await post<RunSnapshot>(url, body);
      ctx.navigate(`/runs/${run.id}`);
    } catch (e) {
      ctx.onError((e as Error).message);
    }
  };
  return (
    <>
      <div
        role="treeitem"
        aria-expanded={hasChildren ? open : undefined}
        aria-level={depth + 1}
        className={cn(
          "group flex min-h-11 items-center gap-2 border-b px-3 py-1.5 text-sm hover:bg-muted/40",
          item.context && "bg-muted/20",
          isDone(item) && "text-muted-foreground",
        )}
      >
        <div
          className="flex shrink-0 items-center self-stretch"
          style={{ width: depth * 24 }}
        >
          {Array.from({ length: depth }, (_, i) => (
            <span
              key={i}
              className="h-full w-6 border-l border-border/70"
              style={{ marginLeft: i === 0 ? 11 : 0 }}
            />
          ))}
        </div>
        <button
          type="button"
          data-slot="tree-toggle"
          className={cn(
            "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-accent",
            !hasChildren && "invisible",
          )}
          aria-label={open ? "Collapse" : "Expand"}
          onClick={() => ctx.toggle(item.id)}
        >
          {open ? (
            <ChevronDownIcon className="size-4" />
          ) : (
            <ChevronRightIcon className="size-4" />
          )}
        </button>
        <span
          className={cn("shrink-0 [&_svg]:size-4", style.color)}
          title={item.type}
        >
          {style.icon}
        </span>
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 font-mono text-xs text-muted-foreground hover:text-primary"
        >
          {itemRef(item)}
        </a>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "truncate",
                depth === 0 && "font-medium",
                isDone(item) && "line-through decoration-muted-foreground/50",
              )}
              title={item.title}
            >
              {item.title}
            </span>
            {item.context && (
              <Badge variant="outline" className="shrink-0 py-0 text-[10px]">
                not in {(ctx.profile?.sprint.singular ?? "sprint").toLowerCase()}
              </Badge>
            )}
            {progress && progress.total > 0 && (
              <span
                className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                title={`${progress.done} of ${progress.total} children done`}
              >
                <span className="h-1.5 w-14 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full bg-emerald-500"
                    style={{
                      width: `${(progress.done / progress.total) * 100}%`,
                    }}
                  />
                </span>
                {progress.done}/{progress.total}
              </span>
            )}
            {!isTask && !item.context && (
              <ReleaseBadge status={ctx.releaseFor(item.id)} />
            )}
          </div>
          {itemRuns.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {itemRuns.map((r) => (
                <Button
                  key={r.id}
                  variant="link"
                  size="xs"
                  className="h-auto px-0 text-xs text-muted-foreground"
                  onClick={() => ctx.navigate(`/runs/${r.id}`)}
                >
                  {r.kind} <StatusBadge status={r.status} />
                  {r.meta.outcome ? ` ${r.meta.outcome}` : ""}
                </Button>
              ))}
            </div>
          )}
        </div>
        <AssigneeSelect item={item} ctx={ctx} />
        <StateSelect
          item={item}
          area={ctx.area}
          onChanged={(w) =>
            ctx.onChanged(w, `${itemRef(w)} moved to ${w.state}`)
          }
          onError={ctx.onError}
        />
        <div className="flex w-[350px] shrink-0 items-center justify-end gap-1">
          {!isTask && !item.context && (
            <>
              <Button
                variant="outline"
                size="xs"
                onClick={() => setSubtasking(true)}
                title={`Have an agent split this item into ${(ctx.profile?.child.plural ?? "tasks").toLowerCase()} with you`}
              >
                <ListTreeIcon /> Subtask
              </Button>
              {(() => {
                const flow = ctx.flowFor(item.id);
                return flow ? (
                  <Button
                    variant="outline"
                    size="xs"
                    data-slot="open-flow"
                    onClick={() => ctx.navigate(`/flows/${flow.id}`)}
                    title={`Open the flow of this story (${FLOW_LABEL[flow.status].label}, ${flow.done}/${flow.total} steps)`}
                  >
                    <RouteIcon /> Flow
                    <Badge
                      variant={FLOW_LABEL[flow.status].variant}
                      className="px-1.5 py-0 text-[10px]"
                    >
                      {FLOW_LABEL[flow.status].label} {flow.done}/{flow.total}
                    </Badge>
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    disabled={!isNotStarted(item)}
                    onClick={() => ctx.onFlow(item)}
                    title={
                      isNotStarted(item)
                        ? `Run the ${(ctx.profile?.child.plural ?? "tasks").toLowerCase()} of this item as a flow: implement, review, merge, test, deploy`
                        : `A flow only starts on an item nobody started yet (this one is ${item.state})`
                    }
                  >
                    <RouteIcon /> Flow
                  </Button>
                );
              })()}
              <StoryTestMenu item={item} ctx={ctx} />
            </>
          )}
          {isTask && (
            <TaskActionBar
              item={item}
              ctx={ctx}
              actions={actions}
              runs={itemRuns}
              act={act}
            />
          )}
        </div>
        <CopyMenu item={item} onCopied={ctx.onInfo} />
      </div>
      {subtasking && (
        <SubtaskDialog
          item={item}
          profile={ctx.profile}
          onClose={() => setSubtasking(false)}
          onStart={(instructions) => {
            setSubtasking(false);
            void act(`/api/workitems/${item.id}/subtask`, {
              area: ctx.area,
              instructions,
            });
          }}
        />
      )}
      {open &&
        node.children.map((c) => (
          <TreeRow key={c.item.id} node={c} depth={depth + 1} ctx={ctx} />
        ))}
    </>
  );
}
