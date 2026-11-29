import {
  CheckIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  LayoutListIcon,
  ListTreeIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { itemRef } from "@/lib/utils";
import { post, useEvents, useLoad } from "../api";
import { useReleases } from "../components/ReleaseBadge";
import { DeployDialog } from "./deployments/DeployDialog";
import type { DeployEnv } from "./deployments/shared";
import { StartFlowDialog } from "./flows/Dialogs";
import type { StoryForFlow } from "./flows/shared";
import { WORK_ITEM_HANDOFF } from "./E2e";
import type {
  Iteration,
  RunSnapshot,
  SettingsView,
  WorkItem,
  WorkItemSnapshot,
} from "../types";
import { ACTIVE, Person, RowContext, StoryFlow, buildTree, filterTree, isDone, sprintLabel } from "./workitems/shared";
import { TreeRow } from "./workitems/TreeRow";

export function WorkItemsPage({ navigate }: { navigate: (p: string) => void }) {
  const settings = useLoad<SettingsView>("/api/settings");
  const [area, setArea] = useState<string>();
  const [view, setView] = useState<"sprint" | "backlog">("sprint");
  const [iteration, setIteration] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [search, setSearch] = useState("");
  const [type, setType] = useState("");
  const [assignee, setAssignee] = useState("");
  const [hideDone, setHideDone] = useState(true);
  const [repo, setRepo] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [overrides, setOverrides] = useState<Map<number, WorkItem>>(new Map());
  const [deploy, setDeploy] = useState<{
    item: { id: number; key?: string; title: string };
    env: DeployEnv;
  }>();
  const [flowStory, setFlowStory] = useState<StoryForFlow>();
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [estimating, setEstimating] = useState(false);
  const chosen =
    area || settings.data?.activeArea || settings.data?.areas[0]?.name;
  const board = settings.data?.areas.find((a) => a.name === chosen);
  const profile = board
    ? settings.data?.trackers.find((t) => t.kind === board.provider)?.profile
    : undefined;
  // What this tracker calls a sprint and a child item: Sprint, Milestone, Cycle; Task, Sub-task, Sub-issue.
  const sprintTerm = profile?.sprint ?? { singular: "Sprint", plural: "Sprints" };
  const childTerm = profile?.child ?? { singular: "Task", plural: "Tasks" };
  const url = chosen
    ? `/api/workitems?area=${encodeURIComponent(chosen)}&view=${view}${view === "sprint" && iteration ? `&iteration=${encodeURIComponent(iteration)}` : ""}${refresh ? `&refresh=${refresh}` : ""}`
    : undefined;
  const snapshot = useLoad<WorkItemSnapshot>(url, [url]);
  const members = useLoad<{ members: Person[]; me?: Person }>(
    chosen
      ? `/api/workitems/members?area=${encodeURIComponent(chosen)}`
      : undefined,
    [chosen],
  );
  const runs = useLoad<RunSnapshot[]>("/api/runs?limit=300");
  useEvents("run", () => runs.reload());
  const storyFlows = useLoad<StoryFlow[]>("/api/flows/stories");
  useEvents("flow", (e) => e.topic === "flow" && storyFlows.reload());
  const e2eTests =
    useLoad<
      {
        workItem?: { id: number };
        story?: { id: number };
        lastRun?: { status: string; at: number };
      }[]
    >("/api/e2e/tests");
  useEvents("e2e.run", () => e2eTests.reload());
  const repos = settings.data?.repos.map((r) => r.name) ?? [];
  const d = snapshot.data;
  // Release status is read for stories and other parents only, not their tasks.
  const releaseIds = useMemo(
    () =>
      d?.view === "sprint"
        ? d.items
            .filter((w) => !w.context && w.type.toLowerCase() !== "task")
            .map((w) => w.id)
        : [],
    [d],
  );
  const releases = useReleases(releaseIds, refresh);

  useEffect(() => setOverrides(new Map()), [d]);
  useEffect(() => {
    if (!repo && repos.length) {
      setRepo(repos[0]);
    }
  }, [repos, repo]);
  // Sprint: open every parent; backlog: start collapsed, it can be long.
  useEffect(() => {
    if (d) {
      setExpanded(
        d.view === "sprint"
          ? new Set(
              d.items
                .filter((w) => d.items.some((c) => c.parentId === w.id))
                .map((w) => w.id),
            )
          : new Set(),
      );
    }
  }, [d]);
  useEffect(() => {
    if (!info) {
      return;
    }
    const t = setTimeout(() => setInfo(undefined), 2500);
    return () => clearTimeout(t);
  }, [info]);

  const items = useMemo(
    () => (d?.items ?? []).map((w) => overrides.get(w.id) ?? w),
    [d, overrides],
  );
  const storyOf = (item: WorkItem): WorkItem | undefined => {
    const parent = item.parentId
      ? items.find((w) => w.id === item.parentId)
      : undefined;
    return parent && parent.type.toLowerCase() !== "task" ? parent : undefined;
  };
  const types = useMemo(
    () => [...new Set(items.map((w) => w.type))].sort(),
    [items],
  );
  const assignees = useMemo(
    () =>
      [...new Set(items.map((w) => w.assignedTo?.name ?? "Unassigned"))].sort(),
    [items],
  );
  // Team members from the work tracker plus anyone already assigned in the list.
  const people = useMemo(() => {
    const map = new Map<string, Person>();
    for (const m of members.data?.members ?? []) {
      map.set(m.email.toLowerCase(), m);
    }
    for (const w of items) {
      if (w.assignedTo?.email && !map.has(w.assignedTo.email.toLowerCase())) {
        map.set(w.assignedTo.email.toLowerCase(), {
          name: w.assignedTo.name,
          email: w.assignedTo.email,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [members.data, items]);
  const tree = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtering = !!(q || type || assignee || hideDone);
    const full = buildTree(items);
    if (!filtering) {
      return full;
    }
    return filterTree(
      full,
      (w) =>
        (!q ||
          w.title.toLowerCase().includes(q) ||
          String(w.id).includes(q) ||
          !!w.key?.toLowerCase().includes(q)) &&
        (!type || w.type === type) &&
        (!assignee || (w.assignedTo?.name ?? "Unassigned") === assignee) &&
        (!hideDone || !isDone(w)),
    );
  }, [items, search, type, assignee, hideDone]);
  // Hiding done items keeps the tree's expand/collapse state; searching expands everything.
  const filtering = !!(search.trim() || type || assignee);
  const expandedSet = useMemo(
    () => (filtering ? new Set(items.map((w) => w.id)) : expanded),
    [filtering, items, expanded],
  );
  const stats = useMemo(() => {
    const top = items.filter(
      (w) => !w.context && w.type.toLowerCase() !== "task",
    );
    const tasks = items.filter((w) => w.type.toLowerCase() === "task");
    return {
      top: top.length,
      topDone: top.filter(isDone).length,
      tasks: tasks.length,
      tasksDone: tasks.filter(isDone).length,
    };
  }, [items]);

  if (settings.data && settings.data.areas.length === 0) {
    return (
      <div className="page">
        <PageHeader title="Work items" />
        <EmptyState
          icon={<LayoutListIcon />}
          title="No work tracking board configured"
          description={`Add a board (${settings.data.trackers.map((t) => t.label).join(", ")}) and the repositories agents may work on in Settings > Work tracking.`}
          action={
            <Button onClick={() => navigate("/settings/work-tracking")}>
              <SettingsIcon /> Add a board
            </Button>
          }
        />
      </div>
    );
  }

  const runsFor = (id: number): RunSnapshot[] =>
    (runs.data ?? [])
      .filter(
        (r) =>
          r.meta.workItemId === id &&
          (ACTIVE.includes(r.status) ||
            Date.now() - r.updatedAt < 7 * 86_400_000),
      )
      .slice(0, 3);
  const estimateSprint = async (): Promise<void> => {
    setEstimating(true);
    try {
      const r = await post<{
        started: number;
        filled: number;
        skipped: { id: number; reason: string }[];
      }>("/api/workitems/sprint-estimate", {
        area: chosen,
        iteration: iteration || d?.iteration?.id,
      });
      if (r.started === 0) {
        const reasons = new Map<string, number>();
        r.skipped.forEach((s) =>
          reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1),
        );
        const summary =
          [...reasons].map(([reason, n]) => `${n} ${reason}`).join(", ") ||
          "no open item";
        setInfo(
          `Nothing to estimate: ${summary}. ${r.filled} process task estimates filled.`,
        );
        setRefresh(Date.now());
      } else {
        navigate("/runs");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setEstimating(false);
    }
  };
  const toggle = (id: number): void => {
    const next = new Set(expanded);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setExpanded(next);
  };
  const ctx: RowContext = {
    area: chosen ?? "",
    profile,
    repo,
    hostWorkspace: settings.data?.hostWorkspace ?? null,
    expanded: expandedSet,
    toggle,
    runsFor,
    navigate,
    onError: setError,
    onInfo: setInfo,
    onChanged: (w, message) => {
      setOverrides(new Map(overrides).set(w.id, w));
      setInfo(message);
    },
    people,
    me: members.data?.me,
    onDeploy: (item, env) =>
      setDeploy({
        item: { id: item.id, key: item.key, title: item.title },
        env,
      }),
    onFlow: (story) =>
      setFlowStory({
        id: story.id,
        key: story.key,
        title: story.title,
        url: story.url,
        tasks: items
          .filter(
            (w) => w.parentId === story.id && w.type.toLowerCase() === "task",
          )
          .map((w) => ({ id: w.id, title: w.title, done: isDone(w) })),
      }),
    flowFor: (storyId) => storyFlows.data?.find((x) => x.storyId === storyId),
    releaseFor: (id) => releases[id],
    e2eFor: (id) => {
      const linked = (e2eTests.data ?? []).filter(
        (t) => t.workItem?.id === id || t.story?.id === id,
      );
      const last = linked
        .filter((t) => t.lastRun)
        .sort((x, y) => y.lastRun!.at - x.lastRun!.at)[0];

      return linked.length
        ? { count: linked.length, status: last?.lastRun?.status }
        : undefined;
    },
    storyOf,
    onE2e: (item) => {
      const story =
        item.type.toLowerCase() === "task" ? storyOf(item) : undefined;
      sessionStorage.setItem(
        WORK_ITEM_HANDOFF,
        JSON.stringify({
          id: item.id,
          title: item.title,
          url: item.url,
          story: story && { id: story.id, title: story.title, url: story.url },
        }),
      );
      navigate(`/e2e/workitem/${item.id}`);
    },
    onRunStoryE2e: (task, story, environment) =>
      void post<{ env: { name: string }; runs: { id: string }[] }>(
        `/api/e2e/workitems/${story.id}/run`,
        {
          environment,
          workItem: { id: task.id, key: task.key, title: task.title, url: task.url },
        },
      )
        .then((r) => {
          setInfo(
            `Started ${r.runs.length} end-to-end run${r.runs.length > 1 ? "s" : ""} of ${itemRef(story)} on ${r.env.name}, recorded on ${itemRef(task)}.`,
          );
          if (r.runs.length === 1) {
            navigate(`/e2e/runs/${r.runs[0].id}`);
            return;
          }
          sessionStorage.setItem(
            WORK_ITEM_HANDOFF,
            JSON.stringify({
              id: story.id,
              title: story.title,
              url: story.url,
            }),
          );
          navigate(`/e2e/workitem/${story.id}`);
        })
        .catch((e: Error) => setError(e.message)),
  };
  const iterations = d?.iterations ?? [];
  const groups: [string, Iteration[]][] = [
    ["Current", iterations.filter((i) => i.timeFrame === "current")],
    ["Upcoming", iterations.filter((i) => i.timeFrame === "future")],
    ["Past", iterations.filter((i) => i.timeFrame === "past").reverse()],
  ];
  const selectedIteration = d?.iteration;

  return (
    <div className="page">
      <DeployDialog
        workItem={deploy?.item}
        env={deploy?.env ?? "stg"}
        area={chosen}
        onClose={() => setDeploy(undefined)}
        navigate={navigate}
      />
      <StartFlowDialog
        story={flowStory}
        area={chosen ?? ""}
        repos={repos}
        defaultRepo={repo}
        onClose={() => setFlowStory(undefined)}
        navigate={navigate}
      />
      <PageHeader
        title="Work items"
        description={
          d ? (
            <>
              {d.board.label}
              {d.view === "sprint" && selectedIteration
                ? ` · ${selectedIteration.name}`
                : d.view === "backlog"
                  ? " · Backlog"
                  : ""}
            </>
          ) : (
            `${sprintTerm.plural} and backlog of your work tracker.`
          )
        }
        actions={
          <>
            {(settings.data?.areas.length ?? 0) > 1 && (
              <NativeSelect
                className="w-44"
                value={chosen}
                onChange={(e) => setArea(e.target.value)}
                title="Board"
              >
                {settings.data?.areas.map((a) => (
                  <option key={a.name}>{a.name}</option>
                ))}
              </NativeSelect>
            )}
            <Button
              variant="outline"
              onClick={() => setRefresh(Date.now())}
              disabled={snapshot.loading}
            >
              {snapshot.loading ? <Spinner /> : <RefreshCwIcon />} Refresh
            </Button>
          </>
        }
      />

      <Card className="gap-0 py-0">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <Tabs
            value={view}
            onValueChange={(v) => setView(v as "sprint" | "backlog")}
          >
            <TabsList>
              <TabsTrigger value="sprint">{sprintTerm.singular}</TabsTrigger>
              <TabsTrigger value="backlog">Backlog</TabsTrigger>
            </TabsList>
          </Tabs>
          {view === "sprint" && (!d || iterations.length > 0) && (
            <NativeSelect
              className="w-72"
              value={iteration || selectedIteration?.id || ""}
              onChange={(e) => setIteration(e.target.value)}
              title={sprintTerm.singular}
            >
              {!iterations.length && (
                <option value="">
                  Loading {sprintTerm.plural.toLowerCase()}...
                </option>
              )}
              {iterations.length > 0 && !selectedIteration && !iteration && (
                <option value="">
                  No current {sprintTerm.singular.toLowerCase()}: pick one
                </option>
              )}
              {groups.map(
                ([label, list]) =>
                  list.length > 0 && (
                    <optgroup key={label} label={label}>
                      {list.map((i) => (
                        <option key={i.id} value={i.id}>
                          {sprintLabel(i)}
                        </option>
                      ))}
                    </optgroup>
                  ),
              )}
            </NativeSelect>
          )}
          {view === "sprint" && selectedIteration && (
            <Button
              variant="outline"
              disabled={estimating || !d}
              title={`Agents split the open items of this ${sprintTerm.singular.toLowerCase()} into ${childTerm.plural.toLowerCase()} (an Implementation ${childTerm.singular.toLowerCase()} while an item has no description). Items already split by Orrery are skipped.`}
              onClick={() =>
                confirm(
                  `Split the items of this ${sprintTerm.singular.toLowerCase()} into ${childTerm.plural.toLowerCase()} without asking you?\n\nEach open item gets its ${childTerm.plural.toLowerCase()} from an agent; one without a description gets a placeholder Implementation ${childTerm.singular.toLowerCase()}.\n\nItems already split by Orrery (marker comment) are skipped.`,
                ) && void estimateSprint()
              }
            >
              {estimating ? <Spinner /> : <ListTreeIcon />} Split{" "}
              {sprintTerm.singular.toLowerCase()}
            </Button>
          )}
          <div className="relative min-w-52 flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="pl-9"
              placeholder="Search title or ID..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <NativeSelect
            className="w-36"
            value={type}
            onChange={(e) => setType(e.target.value)}
            title="Type"
          >
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </NativeSelect>
          <NativeSelect
            className="w-44"
            value={assignee}
            onChange={(e) => setAssignee(e.target.value)}
            title="Assigned to"
          >
            <option value="">Anyone</option>
            {assignees.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </NativeSelect>
          <label className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
            <Switch checked={hideDone} onCheckedChange={setHideDone} /> Hide
            done
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {d && (
            <span className="flex items-center gap-2">
              {snapshot.loading && <Spinner className="size-3" />}
              {stats.topDone}/{stats.top} items done · {stats.tasksDone}/
              {stats.tasks} {childTerm.plural.toLowerCase()} done
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <span>Implement in</span>
            <NativeSelect
              size="sm"
              className="w-52"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              title="Repository used by Implement"
            >
              {repos.length === 0 && (
                <option value="">no repository configured</option>
              )}
              {repos.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </NativeSelect>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setExpanded(new Set(items.map((w) => w.id)))}
              disabled={filtering}
            >
              <ChevronsUpDownIcon /> Expand all
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setExpanded(new Set())}
              disabled={filtering}
            >
              <ChevronsDownUpIcon /> Collapse all
            </Button>
          </div>
        </div>
        {(error || info || snapshot.error || repos.length === 0) && (
          <div className="flex flex-col gap-2 border-b p-3">
            {snapshot.error && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertDescription>{snapshot.error}</AlertDescription>
              </Alert>
            )}
            {error && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertDescription className="flex items-center justify-between gap-2">
                  {error}
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setError(undefined)}
                  >
                    Dismiss
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {info && (
              <Alert variant="info">
                <CheckIcon />
                <AlertDescription>{info}</AlertDescription>
              </Alert>
            )}
            {repos.length === 0 && (
              <Alert variant="warning">
                <TriangleAlertIcon />
                <AlertDescription>
                  No repositories configured: Implement needs one (Settings).
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}
        <div role="tree" aria-label="Work items">
          {snapshot.loading && !d && (
            <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
              <Spinner /> Loading work items from the work tracker...
            </div>
          )}
          {d && tree.length === 0 && (
            <div className="p-6">
              <EmptyState
                icon={<LayoutListIcon />}
                title={
                  filtering
                    ? "Nothing matches the filters"
                    : hideDone && items.length
                      ? 'Everything here is done (turn off "Hide done" to see it)'
                      : view === "sprint"
                        ? iterations.length === 0
                          ? `This board has no ${sprintTerm.plural.toLowerCase()}: see its backlog`
                          : selectedIteration
                            ? `No work item in this ${sprintTerm.singular.toLowerCase()}`
                            : `No current ${sprintTerm.singular.toLowerCase()}: pick one above`
                        : "The backlog is empty"
                }
              />
            </div>
          )}
          {tree.map((n) => (
            <TreeRow key={n.item.id} node={n} depth={0} ctx={ctx} />
          ))}
        </div>
      </Card>
    </div>
  );
}
