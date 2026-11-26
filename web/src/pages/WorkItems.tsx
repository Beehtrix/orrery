import {
  BookOpenIcon,
  BugIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CircleDotIcon,
  ClipboardCheckIcon,
  CodeIcon,
  ContainerIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FlaskConicalIcon,
  FolderGit2Icon,
  GlobeIcon,
  LaptopIcon,
  ListChecksIcon,
  LayoutListIcon,
  LinkIcon,
  ListTreeIcon,
  RefreshCwIcon,
  RocketIcon,
  RouteIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SquareArrowOutUpRightIcon,
  SquareCheckBigIcon,
  TrophyIcon,
  TriangleAlertIcon,
  UserCheckIcon,
  UserXIcon,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { cn, itemRef } from "@/lib/utils";
import { get, post, put, useEvents, useLoad } from "../api";
import { StatusBadge } from "../components/RunPanel";
import { ReleaseBadge, useReleases } from "../components/ReleaseBadge";
import {
  ModelSelect,
  rememberModel,
  useCodingModelChoice,
} from "../components/ModelSelect";
import { DeployDialog, type DeployEnv } from "./Deployments";
import { StartFlowDialog, type StoryForFlow } from "./Flows";
import { WORK_ITEM_HANDOFF } from "./E2e";
import { e2eAccess, type E2eSummary } from "./e2e/access";
import type {
  Iteration,
  ReleaseStatus,
  RunSnapshot,
  SettingsView,
  TaskActions,
  WorkItem,
  WorkItemSnapshot,
  WorkItemState,
} from "../types";

const ACTIVE = [
  "queued",
  "running",
  "coding",
  "reviewing",
  "fixing",
  "publishing",
  "testing",
  "subtasking",
  "needsInput",
];

interface Person {
  name: string;
  email: string;
}
const DONE_STATES = new Set([
  "done",
  "closed",
  "removed",
  "completed",
  "resolved",
]);
const isDone = (w: WorkItem): boolean => DONE_STATES.has(w.state.toLowerCase());

const TYPE_STYLE: Record<string, { icon: ReactNode; color: string }> = {
  "user story": { icon: <BookOpenIcon />, color: "text-sky-500" },
  bug: { icon: <BugIcon />, color: "text-rose-500" },
  task: { icon: <SquareCheckBigIcon />, color: "text-amber-500" },
  spike: { icon: <FlaskConicalIcon />, color: "text-violet-500" },
  feature: { icon: <TrophyIcon />, color: "text-fuchsia-500" },
};
export const typeStyle = (type: string): { icon: ReactNode; color: string } =>
  TYPE_STYLE[type.toLowerCase()] ?? {
    icon: <CircleDotIcon />,
    color: "text-muted-foreground",
  };

const STATE_COLORS: Record<string, string> = {
  proposed: "#b2b2b2",
  inprogress: "#007acc",
  resolved: "#ff9d00",
  completed: "#339933",
  removed: "#ffffff",
};

const IMPLEMENT_MODES: {
  mode: "container" | "local" | "vscode";
  label: string;
  icon: ReactNode;
  hint: (root: string) => string;
}[] = [
  {
    mode: "container",
    label: "Agent, isolated worktree",
    icon: <ContainerIcon />,
    hint: () =>
      "Copilot CLI codes, reviews and opens the PR in its own checkout of the branch (in your local folder when mounted). Open it in VS Code on your computer.",
  },
  {
    mode: "local",
    label: "Agent, in my local folder",
    icon: <FolderGit2Icon />,
    hint: (root) =>
      `Same agent flow in a checkout under ${root}\_orrery you can watch and open in VS Code.`,
  },
  {
    mode: "vscode",
    label: "Hand off to VS Code",
    icon: <SquareArrowOutUpRightIcon />,
    hint: (root) =>
      `Prepares the branch under ${root}\_orrery with a /wi-<id> prompt; you run Copilot agent mode yourself.`,
  },
];

interface Node {
  item: WorkItem;
  children: Node[];
}

function buildTree(items: WorkItem[]): Node[] {
  const nodes = new Map(
    items.map((i) => [i.id, { item: i, children: [] as Node[] }]),
  );
  const roots: Node[] = [];
  for (const n of nodes.values()) {
    const parent = n.item.parentId ? nodes.get(n.item.parentId) : undefined;
    (parent ? parent.children : roots).push(n);
  }
  return roots;
}

/** Keeps a node when it or any descendant matches; matching children of a kept parent stay visible. */
function filterTree(nodes: Node[], keep: (w: WorkItem) => boolean): Node[] {
  return nodes.flatMap((n) => {
    const children = filterTree(n.children, keep);
    return keep(n.item) || children.length ? [{ item: n.item, children }] : [];
  });
}

function countTasks(n: Node): { done: number; total: number } {
  const all = n.children.flatMap((c) => [c, ...c.children]);
  return { done: all.filter((c) => isDone(c.item)).length, total: all.length };
}

function sprintLabel(i: Iteration): string {
  const fmt = (s?: string): string =>
    s
      ? new Date(s).toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        })
      : "";
  const dates = i.startDate
    ? ` (${fmt(i.startDate)} - ${fmt(i.finishDate)})`
    : "";
  return `${i.name}${dates}`;
}

async function copy(text: string, html?: string): Promise<void> {
  if (html && "ClipboardItem" in window) {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      }),
    ]);
    return;
  }
  await navigator.clipboard.writeText(text);
}

const escapeHtml = (s: string): string =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );

const initials = (name: string): string =>
  name
    .split(/[\s,.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("");

function Avatar({ name }: { name?: string }) {
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold",
        name
          ? "bg-primary/20 text-primary"
          : "border border-dashed text-muted-foreground",
      )}
    >
      {name ? initials(name) : ""}
    </span>
  );
}

function AssigneeSelect({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
  const [filter, setFilter] = useState("");
  const [saving, setSaving] = useState(false);
  const q = filter.trim().toLowerCase();
  const people = ctx.people
    .filter(
      (p) =>
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.email.toLowerCase().includes(q),
    )
    .slice(0, 50);
  const assign = async (email: string, name?: string): Promise<void> => {
    setSaving(true);
    try {
      const updated = await put<WorkItem | undefined>(
        `/api/workitems/${item.id}/assignee`,
        { area: ctx.area, assignee: email },
      );
      ctx.onChanged(
        {
          ...item,
          ...(updated ?? {}),
          assignedTo: updated
            ? updated.assignedTo
            : email
              ? { name: name ?? email, email }
              : undefined,
        },
        email
          ? `${itemRef(item)} assigned to ${name ?? email}`
          : `${itemRef(item)} unassigned`,
      );
    } catch (e) {
      ctx.onError(`${itemRef(item)}: ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <DropdownMenu onOpenChange={(open) => !open && setFilter("")}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="hidden h-7 w-40 justify-start gap-2 px-2 font-normal text-muted-foreground lg:flex"
          disabled={saving}
          title={item.assignedTo?.email ?? "Assign"}
        >
          {saving ? (
            <Spinner className="size-3" />
          ) : (
            <Avatar name={item.assignedTo?.name} />
          )}
          <span className="truncate">
            {item.assignedTo?.name ?? "Unassigned"}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <div className="p-1">
          <Input
            autoFocus
            className="h-8"
            placeholder="Search people..."
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
        </div>
        {ctx.me && ctx.me.email !== item.assignedTo?.email && (
          <DropdownMenuItem
            onSelect={() => void assign(ctx.me!.email, ctx.me!.name)}
          >
            <UserCheckIcon /> Assign to me
          </DropdownMenuItem>
        )}
        {item.assignedTo && (
          <DropdownMenuItem onSelect={() => void assign("")}>
            <UserXIcon /> Unassign
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <div className="max-h-64 overflow-y-auto">
          {people.map((p) => (
            <DropdownMenuItem
              key={p.email}
              onSelect={() => void assign(p.email, p.name)}
            >
              <Avatar name={p.name} />
              <div className="flex min-w-0 flex-col">
                <span className="truncate">{p.name}</span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {p.email}
                </span>
              </div>
              {p.email === item.assignedTo?.email && (
                <CheckIcon className="ml-auto" />
              )}
            </DropdownMenuItem>
          ))}
          {people.length === 0 && (
            <div className="px-2 py-3 text-center text-xs text-muted-foreground">
              No one matches.
            </div>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const stateCache = new Map<string, Promise<WorkItemState[]>>();

function loadStates(area: string, type: string): Promise<WorkItemState[]> {
  const key = `${area}|${type}`;
  let p = stateCache.get(key);
  if (!p) {
    p = get<WorkItemState[]>(
      `/api/workitems/states?area=${encodeURIComponent(area)}&type=${encodeURIComponent(type)}`,
    );
    stateCache.set(key, p);
    p.catch(() => stateCache.delete(key));
  }
  return p;
}

function StateSelect({
  item,
  area,
  onChanged,
  onError,
}: {
  item: WorkItem;
  area: string;
  onChanged: (w: WorkItem) => void;
  onError: (m: string) => void;
}) {
  const [states, setStates] = useState<WorkItemState[]>();
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState<string>();
  const [hours, setHours] = useState("");
  useEffect(() => {
    let live = true;
    loadStates(area, item.type)
      .then((s) => live && setStates(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [area, item.type]);
  const current = states?.find((s) => s.name === item.state);
  const color = current?.color
    ? `#${current.color}`
    : (STATE_COLORS[(current?.category ?? "").toLowerCase()] ??
      (isDone(item) ? "#339933" : "#b2b2b2"));
  const change = async (
    state: string,
    completedWork?: number,
  ): Promise<void> => {
    if (state === item.state) {
      return;
    }
    setSaving(true);
    try {
      const closing = isClosing(state);
      const updated = await put<WorkItem | undefined>(
        `/api/workitems/${item.id}/state`,
        { area, state, completedWork, closing },
      );
      onChanged({
        ...item,
        ...(updated ?? {}),
        state: updated?.state ?? state,
        ...(completedWork ? { completedWork } : {}),
      });
    } catch (e) {
      onError(`${itemRef(item)}: ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };
  const isClosing = (state: string): boolean =>
    item.type.toLowerCase() === "task" &&
    (states?.find((s) => s.name === state)?.category?.toLowerCase() ===
      "completed" ||
      /^(closed|done)$/i.test(state));
  // Closing a task nobody logged time on: ask for the time first.
  const needsTime = (state: string): boolean =>
    isClosing(state) && !item.completedWork;
  const pick = (state: string): void => {
    if (needsTime(state)) {
      setHours(String(item.originalEstimate ?? item.remainingWork ?? ""));
      setAsking(state);
    } else {
      void change(state);
    }
  };
  const parsedHours = Number(hours);
  const validHours =
    hours.trim() !== "" &&
    Number.isFinite(parsedHours) &&
    parsedHours > 0 &&
    parsedHours <= 1000;
  const confirmTime = (): void => {
    if (asking && validHours) {
      const state = asking;
      setAsking(undefined);
      void change(state, parsedHours);
    }
  };
  return (
    <>
      <Dialog open={!!asking} onOpenChange={(o) => !o && setAsking(undefined)}>
        <DialogContent className="max-w-sm">
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              confirmTime();
            }}
          >
            <DialogHeader>
              <DialogTitle>How much time did you put on it?</DialogTitle>
              <DialogDescription>
                {itemRef(item)} {item.title} has no completed work. Enter the
                hours spent, then it moves to {asking}.
              </DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min="0"
                step="0.25"
                autoFocus
                aria-label="Hours spent"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                className="w-28"
              />
              <span className="text-sm text-muted-foreground">hours</span>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setAsking(undefined)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!validHours}>
                Move to {asking}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className="h-7 w-36 justify-start gap-2 px-2 font-normal"
            disabled={saving}
            aria-label={`State of ${item.id}: ${item.state}`}
          >
            {saving ? (
              <Spinner className="size-3" />
            ) : (
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
            )}
            <span className="truncate">{item.state}</span>
            <ChevronDownIcon className="ml-auto size-3 opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          <DropdownMenuLabel>Change state</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {!states && (
            <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
              <Spinner className="size-3" /> Loading states...
            </div>
          )}
          {states?.map((s) => (
            <DropdownMenuItem key={s.name} onSelect={() => pick(s.name)}>
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{
                  backgroundColor: s.color
                    ? `#${s.color}`
                    : STATE_COLORS[(s.category ?? "").toLowerCase()],
                }}
              />
              {s.name}
              {s.name === item.state && <CheckIcon className="ml-auto" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

function CopyMenu({
  item,
  onCopied,
}: {
  item: WorkItem;
  onCopied: (m: string) => void;
}) {
  const run = (label: string, text: string, html?: string): void =>
    void copy(text, html).then(() => onCopied(`${label} copied`));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7"
          aria-label={`More actions for ${item.id}`}
        >
          <EllipsisIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem asChild>
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className="no-underline hover:no-underline"
          >
            <ExternalLinkIcon /> Open
          </a>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => run("Link", item.url)}>
          <LinkIcon /> Copy link
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            run(
              "Title with link",
              `${item.type} ${itemRef(item)}: ${item.title}`,
              `<a href="${escapeHtml(item.url)}">${escapeHtml(`${item.type} ${itemRef(item)}`)}</a>: ${escapeHtml(item.title)}`,
            )
          }
        >
          <CopyIcon /> Copy title with link
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            run(
              "Markdown link",
              `[${item.type} ${itemRef(item)}: ${item.title.replace(/[[\]]/g, "")}](${item.url})`,
            )
          }
        >
          <CopyIcon /> Copy as Markdown
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => run(itemRef(item), itemRef(item))}>
          <ClipboardCheckIcon /> Copy {itemRef(item)}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface RowContext {
  area: string;
  repo: string;
  hostWorkspace: string | null;
  expanded: Set<number>;
  toggle: (id: number) => void;
  runsFor: (id: number) => RunSnapshot[];
  navigate: (p: string) => void;
  onError: (m: string) => void;
  onInfo: (m: string) => void;
  onChanged: (w: WorkItem, message: string) => void;
  people: Person[];
  me?: Person;
  onDeploy: (item: WorkItem, env: DeployEnv) => void;
  onFlow: (story: WorkItem) => void;
  flowFor: (storyId: number) => StoryFlow | undefined;
  releaseFor: (id: number) => ReleaseStatus | undefined;
  e2eFor: (id: number) => E2eSummary | undefined;
  onE2e: (item: WorkItem) => void;
  storyOf: (item: WorkItem) => WorkItem | undefined;
  onRunStoryE2e: (
    task: WorkItem,
    story: WorkItem,
    environment: "dev" | "staging",
  ) => void;
}

/** The flow of a story, as listed by /api/flows/stories. */
interface StoryFlow {
  storyId: number;
  id: string;
  status: "running" | "paused" | "attention" | "done" | "stopped" | "failed";
  done: number;
  total: number;
}

const FLOW_LABEL: Record<
  StoryFlow["status"],
  { label: string; variant: BadgeVariant }
> = {
  running: { label: "running", variant: "info" },
  paused: { label: "paused", variant: "secondary" },
  attention: { label: "needs you", variant: "warning" },
  done: { label: "done", variant: "success" },
  stopped: { label: "stopped", variant: "secondary" },
  failed: { label: "failed", variant: "destructive" },
};

/** Story states (lower case) a flow may start from; mirrors STORY_START_STATES of the server. */
const FLOW_START_STATES = ["approved", "new"];

/** Used when the server sent no actions for a task (older payload), so nothing gets hidden by mistake. */
const ALL_TASK_ACTIONS: TaskActions = {
  implement: true,
  test: ["local", "dev", "staging"],
  deploy: ["stg", "prd"],
};

/** Mounted each time the Implement menu opens, so the model starts on the last one used. */
function ImplementOptions({
  item,
  ctx,
  act,
}: {
  item: WorkItem;
  ctx: RowContext;
  act: (url: string, body: unknown) => Promise<void>;
}) {
  const choice = useCodingModelChoice();
  return (
    <>
      <div className="flex flex-col gap-1 px-2 pt-1 pb-2">
        <span className="text-xs font-medium text-muted-foreground">
          Model for the agents
        </span>
        <ModelSelect choice={choice} size="sm" />
      </div>
      <DropdownMenuSeparator />
      {IMPLEMENT_MODES.map((m) => (
        <DropdownMenuItem
          key={m.mode}
          disabled={!ctx.repo || (m.mode !== "container" && !ctx.hostWorkspace)}
          className="items-start"
          onSelect={() => {
            const model =
              m.mode === "vscode" ? undefined : choice.model || undefined;
            if (model) {
              rememberModel("implement", model);
            }
            void act(`/api/workitems/${item.id}/implement`, {
              area: ctx.area,
              repo: ctx.repo,
              mode: m.mode,
              model,
            });
          }}
        >
          {m.icon}
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">{m.label}</span>
            <span className="text-xs text-muted-foreground">
              {m.mode !== "container" && !ctx.hostWorkspace
                ? "Mount your local folder first (HOST_WORKSPACE_PATH, see README)."
                : m.mode === "vscode"
                  ? `${m.hint(ctx.hostWorkspace ?? "")} Pick the model in VS Code.`
                  : m.hint(ctx.hostWorkspace ?? "")}
            </span>
          </div>
        </DropdownMenuItem>
      ))}
    </>
  );
}

type ActionTone = "neutral" | "info" | "warning" | "danger";

const ACTION_TONE: Record<ActionTone, { tile: string; icon: string }> = {
  neutral: { tile: "bg-muted", icon: "text-muted-foreground" },
  info: { tile: "bg-sky-500/15", icon: "text-sky-600 dark:text-sky-300" },
  warning: {
    tile: "bg-amber-500/15",
    icon: "text-amber-600 dark:text-amber-300",
  },
  danger: { tile: "bg-rose-500/15", icon: "text-rose-600 dark:text-rose-300" },
};

/** The three triggers read as one connected control: Implement, then Test, then Deploy. */
const GROUP_BUTTON =
  "rounded-none first:rounded-l-md last:rounded-r-md [&:not(:first-child)]:-ml-px focus-visible:relative focus-visible:z-10";

function ActionOption({
  icon: Icon,
  tone,
  title,
  tag,
  description,
  disabled,
  onSelect,
}: {
  icon: LucideIcon;
  tone: ActionTone;
  title: string;
  tag?: string;
  description: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      className="items-start gap-3 py-2"
      disabled={disabled}
      onSelect={onSelect}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md",
          ACTION_TONE[tone].tile,
        )}
      >
        <Icon className={cn("size-4", ACTION_TONE[tone].icon)} />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 font-medium">
          {title}
          {tag && (
            <span
              className={cn(
                "rounded px-1.5 text-[10px] font-semibold uppercase tracking-wide",
                ACTION_TONE[tone].tile,
                ACTION_TONE[tone].icon,
              )}
            >
              {tag}
            </span>
          )}
        </span>
        <span className="text-xs leading-snug text-muted-foreground">
          {description}
        </span>
      </span>
    </DropdownMenuItem>
  );
}

function ActionTrigger({
  icon: Icon,
  label,
  busy,
  variant,
  title,
  badge,
  className,
}: {
  icon: LucideIcon;
  label: string;
  busy?: boolean;
  variant: "default" | "outline";
  title: string;
  badge?: ReactNode;
  className?: string;
}) {
  return (
    <DropdownMenuTrigger asChild>
      <Button
        variant={variant}
        size="xs"
        className={className ?? GROUP_BUTTON}
        title={title}
        aria-label={title}
      >
        {busy ? <Spinner className="size-3.5" /> : <Icon />} {label}
        {badge}
        <ChevronDownIcon className="size-3 opacity-70" />
      </Button>
    </DropdownMenuTrigger>
  );
}

const E2E_TONE: Record<string, BadgeVariant> = {
  passed: "success",
  failed: "destructive",
  error: "destructive",
  running: "info",
  waiting: "warning",
  cancelled: "secondary",
};

/** Count of the end-to-end tests, colored by the last run, shown on the Test trigger. */
function E2eCount({ summary }: { summary?: E2eSummary }) {
  return summary ? (
    <Badge
      variant={(summary.status && E2E_TONE[summary.status]) || "secondary"}
      className="px-1.5 py-0 text-[10px]"
      title={`${summary.count} end-to-end test${summary.count > 1 ? "s" : ""}${summary.status ? `, last run ${summary.status}` : ""}`}
    >
      {summary.count}
    </Badge>
  ) : null;
}

function E2eOption({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
  const e2e = ctx.e2eFor(item.id);
  const story =
    item.type.toLowerCase() === "task" ? ctx.storyOf(item) : undefined;
  return (
    <ActionOption
      icon={ListChecksIcon}
      tone="neutral"
      title={e2e ? `End-to-end tests (${e2e.count})` : "End-to-end test"}
      tag="Designer"
      description={
        e2e
          ? `${e2e.status ? `Last run ${e2e.status}. ` : ""}Open, edit or run the tests of ${itemRef(item)}${item.type.toLowerCase() === "task" ? "" : " and its tasks"}.`
          : `Design or record steps across APIs, the browser, messages and databases; replay them on any environment with evidence.${story ? ` Also listed on ${itemRef(story)}.` : ""}`
      }
      onSelect={() => ctx.onE2e(item)}
    />
  );
}

const ENV_LABEL = { dev: "Dev", staging: "Staging" } as const;

function E2eRunOption({
  item,
  ctx,
  environment,
}: {
  item: WorkItem;
  ctx: RowContext;
  environment: "dev" | "staging";
}) {
  const story = ctx.storyOf(item);
  const tests = story ? ctx.e2eFor(story.id) : undefined;
  return (
    <ActionOption
      icon={ListChecksIcon}
      tone="neutral"
      title="Run the story's E2E tests"
      tag={ENV_LABEL[environment]}
      disabled={!story || !tests}
      description={
        !story
          ? "This task has no user story or bug above it."
          : tests
            ? `Runs the ${tests.count} end-to-end test${tests.count > 1 ? "s" : ""} of ${itemRef(story)} on ${ENV_LABEL[environment]} and records the runs on ${itemRef(item)} as evidence.`
            : `${itemRef(story)} has no end-to-end test yet: design them from its Test menu.`
      }
      onSelect={() => story && ctx.onRunStoryE2e(item, story, environment)}
    />
  );
}

/** The Test menu of stories and bugs: their tests are end-to-end tests, with the ones of their tasks. */
function StoryTestMenu({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
  return (
    <DropdownMenu>
      <ActionTrigger
        icon={FlaskConicalIcon}
        label="Test"
        variant="outline"
        className=""
        title={`Test ${itemRef(item)}`}
        badge={<E2eCount summary={ctx.e2eFor(item.id)} />}
      />
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel>Test {itemRef(item)}</DropdownMenuLabel>
        <E2eOption item={item} ctx={ctx} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TaskActionBar({
  item,
  ctx,
  actions,
  runs,
  act,
}: {
  item: WorkItem;
  ctx: RowContext;
  actions: TaskActions;
  runs: RunSnapshot[];
  act: (url: string, body: unknown) => Promise<void>;
}) {
  const [confirmFa, setConfirmFa] = useState(false);
  const busy = (kind: RunSnapshot["kind"]): boolean =>
    runs.some((r) => r.kind === kind && ACTIVE.includes(r.status));
  const test = (body: Record<string, unknown>): void =>
    void act(`/api/workitems/${item.id}/test`, { area: ctx.area, ...body });
  const own = ctx.e2eFor(item.id);
  const e2e = e2eAccess(item, actions, own);
  const story = e2e?.kind === "run" ? ctx.storyOf(item) : undefined;
  const badge =
    e2e?.kind === "run" ? (story ? ctx.e2eFor(story.id) : undefined) : own;
  return (
    <>
      <div
        role="group"
        aria-label={`Actions for task ${item.id}`}
        className="inline-flex items-center"
      >
        {actions.implement && (
          <DropdownMenu>
            <ActionTrigger
              icon={CodeIcon}
              label="Implement"
              variant="default"
              busy={busy("implement")}
              title={
                busy("implement")
                  ? `An implementation of ${itemRef(item)} is running`
                  : ctx.repo
                    ? `Implement ${itemRef(item)} in ${ctx.repo}`
                    : `Implement ${itemRef(item)}`
              }
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>
                Implement {itemRef(item)}
                {ctx.repo && <> in {ctx.repo}</>}
              </DropdownMenuLabel>
              {!ctx.repo && (
                <div className="mx-1 mb-1 flex items-start gap-2 rounded-md bg-amber-500/15 px-2 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                  <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
                  Pick a repository in the toolbar to enable these options.
                </div>
              )}
              <DropdownMenuSeparator />
              <ImplementOptions item={item} ctx={ctx} act={act} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {(actions.test.length > 0 || e2e) && (
          <DropdownMenu>
            <ActionTrigger
              icon={FlaskConicalIcon}
              label="Test"
              variant="outline"
              busy={busy("test")}
              title={
                busy("test")
                  ? `A test of ${itemRef(item)} is running`
                  : `Test ${itemRef(item)}`
              }
              badge={<E2eCount summary={badge} />}
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>Test {itemRef(item)}</DropdownMenuLabel>
              {actions.test.includes("local") && (
                <ActionOption
                  icon={LaptopIcon}
                  tone="neutral"
                  title="Feature branch"
                  tag="Local"
                  disabled={!ctx.repo}
                  description={
                    ctx.repo
                      ? `Pulls the latest branch of ${itemRef(item)} from ${ctx.repo}, runs it here and tests with curl or Playwright.`
                      : "Pick a repository in the toolbar first."
                  }
                  onSelect={() =>
                    test({ environment: "local", repo: ctx.repo })
                  }
                />
              )}
              {actions.test.includes("dev") && (
                <ActionOption
                  icon={ServerIcon}
                  tone="info"
                  title="Technical test"
                  tag="Dev"
                  description="Runs the test cases against DEV and documents them in Confluence."
                  onSelect={() => test({ environment: "dev" })}
                />
              )}
              {actions.test.includes("staging") && (
                <>
                  <DropdownMenuSeparator />
                  <ActionOption
                    icon={ClipboardCheckIcon}
                    tone="warning"
                    title="FA test"
                    tag="Staging"
                    description="Functional acceptance test on staging. Asks you to confirm first."
                    onSelect={() => setConfirmFa(true)}
                  />
                </>
              )}
              {actions.test.length > 0 && e2e && <DropdownMenuSeparator />}
              {e2e?.kind === "design" && <E2eOption item={item} ctx={ctx} />}
              {e2e?.kind === "run" && (
                <E2eRunOption
                  item={item}
                  ctx={ctx}
                  environment={e2e.environment}
                />
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {actions.deploy.length > 0 && (
          <DropdownMenu>
            <ActionTrigger
              icon={RocketIcon}
              label="Deploy"
              variant="outline"
              title={`Release ${itemRef(item)} through the GitOps repository`}
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>Release {itemRef(item)}</DropdownMenuLabel>
              {actions.deploy.includes("stg") && (
                <ActionOption
                  icon={RocketIcon}
                  tone="warning"
                  title="Release the dev tag"
                  tag="Staging"
                  description="Promotes the component from dev to stg. You review the plan before anything starts."
                  onSelect={() => ctx.onDeploy(item, "stg")}
                />
              )}
              {actions.deploy.includes("prd") && (
                <>
                  {actions.deploy.includes("stg") && <DropdownMenuSeparator />}
                  <ActionOption
                    icon={GlobeIcon}
                    tone="danger"
                    title="Release the stg tag"
                    tag="Production"
                    description="Promotes the component from stg to prd. Customer facing, so check the plan carefully."
                    onSelect={() => ctx.onDeploy(item, "prd")}
                  />
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <Dialog open={confirmFa} onOpenChange={setConfirmFa}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Run the FA test on staging?</DialogTitle>
            <DialogDescription>
              The agent runs the functional acceptance cases of {itemRef(item)}{" "}
              against staging and documents the result. {item.title}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmFa(false)}>
              Cancel
            </Button>
            <Button
              autoFocus
              onClick={() => {
                setConfirmFa(false);
                test({ environment: "staging" });
              }}
            >
              <ClipboardCheckIcon /> Run FA test
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SubtaskDialog({
  item,
  onClose,
  onStart,
}: {
  item: WorkItem;
  onClose: () => void;
  onStart: (instructions: string) => void;
}) {
  const [instructions, setInstructions] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onStart(instructions.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ListTreeIcon className="size-5 text-primary" /> Task{" "}
              {itemRef(item)} with an agent
            </DialogTitle>
            <DialogDescription>{item.title}</DialogDescription>
          </DialogHeader>
          <Alert>
            <AlertDescription>
              Starting this launches an agent right away. It reads the item and
              the relevant code, proposes the granular tasks with their hours
              and discusses them with you in the run. Nothing is created in
              Azure DevOps until you approve the split.
            </AlertDescription>
          </Alert>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor={`subtask-instructions-${item.id}`}
              className="text-sm font-medium"
            >
              Instructions for the agent{" "}
              <span className="font-normal text-muted-foreground">
                (optional)
              </span>
            </label>
            <Textarea
              id={`subtask-instructions-${item.id}`}
              autoFocus
              rows={5}
              maxLength={4000}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  onStart(instructions.trim());
                }
              }}
              placeholder="For example: one task per repository, keep the backend and the UI separate, the API contract is already agreed, count 2 h for the migration."
            />
            <span className="text-xs text-muted-foreground">
              The agent takes these into account when it splits the item.
              Ctrl+Enter starts it.
            </span>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">
              <ListTreeIcon /> Start tasking
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TreeRow({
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
                not in sprint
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
                title="Have an agent split this item into child tasks with you"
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
                    disabled={
                      !FLOW_START_STATES.includes(item.state.toLowerCase())
                    }
                    onClick={() => ctx.onFlow(item)}
                    title={
                      FLOW_START_STATES.includes(item.state.toLowerCase())
                        ? "Run the tasks of this story as a flow: implement, review, merge, test, deploy"
                        : `A flow only starts on an Approved or New story (this one is ${item.state})`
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
          description="Add a board (Azure DevOps, Jira, GitHub, GitLab or Linear) and the repositories agents may work on in Settings > Work tracking."
          action={
            <Button onClick={() => navigate("/settings/azure-devops")}>
              <SettingsIcon /> Set up Azure DevOps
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
              {d.team.project} / {d.team.team}
              {d.view === "sprint" && selectedIteration
                ? ` · ${selectedIteration.name}`
                : d.view === "backlog"
                  ? " · Backlog"
                  : ""}
            </>
          ) : (
            "Sprints and backlog of your work tracker."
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
              <TabsTrigger value="sprint">Sprint</TabsTrigger>
              <TabsTrigger value="backlog">Backlog</TabsTrigger>
            </TabsList>
          </Tabs>
          {view === "sprint" && (
            <NativeSelect
              className="w-72"
              value={iteration || selectedIteration?.id || ""}
              onChange={(e) => setIteration(e.target.value)}
              title="Sprint"
            >
              {!iterations.length && (
                <option value="">Loading sprints...</option>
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
          {view === "sprint" && (
            <Button
              variant="outline"
              disabled={estimating || !d}
              title="Task the sprint: user stories are split into dev tasks with hours (a placeholder Implementation task while a story has no description), other items get one Implementation task. Stories already tasked by Orrery are skipped."
              onClick={() =>
                confirm(
                  "Task this sprint without asking you?\n\nUser stories are split into dev tasks with hours, process task efforts are set and the Tasking task is set to Removed. Stories without a description get a placeholder Implementation task. Bugs and other items get one Implementation task.\n\nStories already tasked by Orrery (marker comment) are skipped.",
                ) && void estimateSprint()
              }
            >
              {estimating ? <Spinner /> : <ListTreeIcon />} Estimate sprint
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
              {stats.tasks} tasks done
              {d.source && (
                <Badge
                  variant={d.source === "rest" ? "success" : "secondary"}
                  className="py-0 text-[10px]"
                  title={
                    d.source === "rest"
                      ? "Read with the work tracker API"
                      : "Read through the work tracker MCP server (slower)"
                  }
                >
                  {d.source === "rest" ? "REST API" : "MCP"}
                </Badge>
              )}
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
                        ? "No work item in this sprint"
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
