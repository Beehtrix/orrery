import {
  BookOpenIcon,
  BugIcon,
  CircleDotIcon,
  ContainerIcon,
  FlaskConicalIcon,
  FolderGit2Icon,
  SquareArrowOutUpRightIcon,
  SquareCheckBigIcon,
  TrophyIcon,
} from "lucide-react";
import { type ReactNode } from "react";
import { type BadgeVariant } from "@/components/ui/badge";
import { type DeployEnv } from "../deployments/shared";
import { type E2eSummary } from "../e2e/access";
import type {
  Iteration,
  ReleaseStatus,
  RunSnapshot,
  TaskActions,
  TrackerProfile,
  WorkItem,
} from "../../types";

export const ACTIVE = [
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

export interface Person {
  name: string;
  email: string;
}

/** Done or dropped, from the category of the state in the tracker's workflow (the name when the category is unknown). */
export const isDone = (w: WorkItem): boolean =>
  w.stateCategory
    ? ["completed", "removed", "resolved"].includes(w.stateCategory.toLowerCase())
    : /^(done|closed|removed|completed|resolved)$/i.test(w.state);

/** Nobody started it yet (New, Approved, To Do, Open, Backlog...): a flow may start on it. */
export const isNotStarted = (w: WorkItem): boolean =>
  w.stateCategory
    ? w.stateCategory.toLowerCase() === "proposed"
    : /^(new|approved|to do|open|backlog|todo)$/i.test(w.state);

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

export const STATE_COLORS: Record<string, string> = {
  proposed: "#b2b2b2",
  inprogress: "#007acc",
  resolved: "#ff9d00",
  completed: "#339933",
  removed: "#ffffff",
};

export const IMPLEMENT_MODES: {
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
      `Same agent flow in a checkout under ${root}_orrery you can watch and open in VS Code.`,
  },
  {
    mode: "vscode",
    label: "Hand off to VS Code",
    icon: <SquareArrowOutUpRightIcon />,
    hint: (root) =>
      `Prepares the branch under ${root}_orrery with a /wi-<id> prompt; you run Copilot agent mode yourself.`,
  },
];

export interface Node {
  item: WorkItem;
  children: Node[];
}

export function buildTree(items: WorkItem[]): Node[] {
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
export function filterTree(nodes: Node[], keep: (w: WorkItem) => boolean): Node[] {
  return nodes.flatMap((n) => {
    const children = filterTree(n.children, keep);
    return keep(n.item) || children.length ? [{ item: n.item, children }] : [];
  });
}

export function countTasks(n: Node): { done: number; total: number } {
  const all = n.children.flatMap((c) => [c, ...c.children]);
  return { done: all.filter((c) => isDone(c.item)).length, total: all.length };
}

export function sprintLabel(i: Iteration): string {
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

export async function copy(text: string, html?: string): Promise<void> {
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

export const escapeHtml = (s: string): string =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );

export const initials = (name: string): string =>
  name
    .split(/[\s,.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("");

export interface RowContext {
  area: string;
  /** How the board's tracker names sprints and child items. */
  profile?: TrackerProfile;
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
export interface StoryFlow {
  storyId: number;
  id: string;
  status: "running" | "paused" | "attention" | "done" | "stopped" | "failed";
  done: number;
  total: number;
}

export const FLOW_LABEL: Record<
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

/** Used when the server sent no actions for a task (older payload), so nothing gets hidden by mistake. */
export const ALL_TASK_ACTIONS: TaskActions = {
  implement: true,
  test: ["local", "dev", "staging"],
  deploy: ["stg", "prd"],
};
