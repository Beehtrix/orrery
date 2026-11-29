import {
  ActivityIcon,
  ArchiveIcon,
  ArrowLeftRightIcon,
  ArchiveRestoreIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  CircleXIcon,
  ClipboardListIcon,
  CodeIcon,
  ExternalLinkIcon,
  FlaskConicalIcon,
  FolderIcon,
  GitForkIcon,
  GitPullRequestIcon,
  HistoryIcon,
  ListTreeIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  PanelLeftCloseIcon,
  PanelRightCloseIcon,
  PlusIcon,
  RouteIcon,
  SearchIcon,
  TableIcon,
  Trash2Icon,
  WandSparklesIcon,
  WrenchIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { del, post, useEvents, useLoad } from "../api";
import { typeStyle } from "../pages/workitems/shared";
import type { RunSnapshot, SessionLeaf, SessionNode } from "../types";

const PREFS_KEY = "orrery:sessions";
const MIN_WIDTH = 220;
const MAX_WIDTH = 640;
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
const BUSY = ACTIVE.filter((s) => s !== "needsInput");

export interface SessionsPrefs {
  open: boolean;
  side: "left" | "right";
  width: number;
  /** Nodes the user opened or closed; the others follow the defaults. */
  expanded: Record<string, boolean>;
  showArchived: boolean;
}

export type UpdateSessionsPrefs = (
  patch:
    Partial<SessionsPrefs> | ((p: SessionsPrefs) => Partial<SessionsPrefs>),
) => void;

const DEFAULT_PREFS: SessionsPrefs = {
  open: true,
  side: "right",
  width: 320,
  expanded: {},
  showArchived: false,
};

function readPrefs(): SessionsPrefs {
  try {
    return {
      ...DEFAULT_PREFS,
      ...(JSON.parse(
        localStorage.getItem(PREFS_KEY) ?? "{}",
      ) as Partial<SessionsPrefs>),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Panel state kept in localStorage, so it survives reloads and app restarts. */
export function useSessionsPrefs(): [SessionsPrefs, UpdateSessionsPrefs] {
  const [prefs, setPrefs] = useState(readPrefs);
  useEffect(
    () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)),
    [prefs],
  );
  const update = useCallback<UpdateSessionsPrefs>(
    (patch) =>
      setPrefs((p) => ({
        ...p,
        ...(typeof patch === "function" ? patch(p) : patch),
      })),
    [],
  );
  return [prefs, update];
}

export const runPath = (r: { id: string; kind: string }): string =>
  r.kind === "chat" ? `/investigate/${r.id}` : `/runs/${r.id}`;

const GROUP_ICONS: Record<string, ReactNode> = {
  workitems: <ClipboardListIcon />,
  tasking: <ListTreeIcon />,
  chats: <MessageSquareTextIcon />,
  older: <HistoryIcon />,
  monitoring: <ActivityIcon />,
  automations: <CalendarClockIcon />,
  other: <FolderIcon />,
};

const KIND_ICONS: Record<SessionLeaf["kind"], ReactNode> = {
  chat: <MessageSquareIcon />,
  implement: <CodeIcon />,
  subtask: <ListTreeIcon />,
  test: <FlaskConicalIcon />,
  automation: <BotIcon />,
  monitoring: <ActivityIcon />,
  fix: <WrenchIcon />,
  autopilot: <WandSparklesIcon />,
  publish: <GitPullRequestIcon />,
};

function shortAgo(ts: number): string {
  const m = Math.round((Date.now() - ts) / 60_000);
  if (m < 1) {
    return "now";
  }
  if (m < 60) {
    return `${m}m`;
  }
  const h = Math.round(m / 60);
  if (h < 24) {
    return `${h}h`;
  }
  const d = Math.round(h / 24);
  return d < 60 ? `${d}d` : `${Math.round(d / 30)}mo`;
}

const signature = (r: {
  status: string;
  title: string;
  archived?: boolean;
}): string => `${r.status}|${r.title}|${!!r.archived}`;
/** A session and its forks, all the way down. */
const family = (l: SessionLeaf): SessionLeaf[] => [
  l,
  ...(l.forks ?? []).flatMap(family),
];
const leaves = (n: SessionNode): SessionLeaf[] => [
  ...n.runs.flatMap(family),
  ...n.children.flatMap(leaves),
];

function ancestors(
  nodes: SessionNode[],
  runId: string,
  trail: SessionNode[] = [],
): SessionNode[] | undefined {
  for (const n of nodes) {
    const path = [...trail, n];
    if (n.runs.some((r) => family(r).some((f) => f.id === runId))) {
      return path;
    }
    const hit = ancestors(n.children, runId, path);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

function prune(nodes: SessionNode[], q: string): SessionNode[] {
  return nodes.flatMap((n) => {
    if (
      `${n.label} ${n.workItem ? `#${n.workItem.id}` : ""}`
        .toLowerCase()
        .includes(q)
    ) {
      return [n];
    }
    const children = prune(n.children, q);
    const runs = n.runs.filter((r) =>
      family(r).some((f) =>
        `${f.label} ${f.detail ?? ""} ${f.title}`.toLowerCase().includes(q),
      ),
    );
    return children.length || runs.length ? [{ ...n, children, runs }] : [];
  });
}

function onActivate(action: () => void): (e: KeyboardEvent) => void {
  return (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      action();
    }
  };
}

function RowAction({
  label,
  onClick,
  href,
  children,
}: {
  label: string;
  onClick?: () => void;
  href?: string;
  children: ReactNode;
}) {
  const className =
    "flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground [&>svg]:size-3.5";
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        title={label}
        aria-label={label}
        className={className}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </a>
    );
  }
  return (
    <button
      type="button"
      data-slot="row-action"
      title={label}
      aria-label={label}
      className={cn(className, "cursor-pointer")}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
    >
      {children}
    </button>
  );
}

function HeaderButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-pressed={pressed}
          className={cn("size-7", pressed && "bg-accent text-primary")}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function LeafStatus({ status }: { status: string }) {
  if (status === "needsInput") {
    return (
      <Badge variant="warning" className="h-4 shrink-0 px-1 text-[10px]">
        input
      </Badge>
    );
  }
  if (BUSY.includes(status)) {
    return <Spinner className="size-3 shrink-0 text-sky-500" />;
  }
  return status === "failed" ? (
    <CircleXIcon className="size-3.5 shrink-0 text-destructive" />
  ) : null;
}

interface TreeCtx {
  selected?: string;
  isOpen: (n: SessionNode) => boolean;
  toggle: (n: SessionNode) => void;
  open: (r: SessionLeaf) => void;
  archive: (ids: string[], archived: boolean) => void;
  remove: (r: SessionLeaf) => void;
  navigate: (path: string) => void;
}

const INDENT = 14;

function LeafRow({
  r,
  depth,
  ctx,
  fork,
}: {
  r: SessionLeaf;
  depth: number;
  ctx: TreeCtx;
  fork?: boolean;
}) {
  const selected = ctx.selected === r.id;
  // Archiving a session takes its forks along.
  const archivable = family(r)
    .filter((f) => !f.archived && !ACTIVE.includes(f.status))
    .map((f) => f.id);
  return (
    <>
      <div
        role="treeitem"
        aria-selected={selected}
        tabIndex={0}
        data-run={r.id}
        title={r.title}
        className={cn(
          "group/row flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-1 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50",
          selected && "bg-accent font-medium",
          r.archived && "opacity-60",
        )}
        style={{ paddingLeft: depth * INDENT + 24 }}
        onClick={() => ctx.open(r)}
        onKeyDown={onActivate(() => ctx.open(r))}
      >
        <span
          className="flex shrink-0 text-muted-foreground [&>svg]:size-3.5"
          title={fork ? "Fork" : undefined}
        >
          {fork ? <GitForkIcon /> : KIND_ICONS[r.kind]}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {r.label}
          {r.detail && (
            <span className="font-normal text-muted-foreground">
              {" "}
              · {r.detail}
            </span>
          )}
        </span>
        <LeafStatus status={r.status} />
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground group-hover/row:hidden group-focus-within/row:hidden">
          {shortAgo(r.updatedAt)}
        </span>
        <span className="hidden shrink-0 items-center group-hover/row:flex group-focus-within/row:flex">
          {r.archived ? (
            <>
              <RowAction
                label="Unarchive"
                onClick={() => ctx.archive([r.id], false)}
              >
                <ArchiveRestoreIcon />
              </RowAction>
              <RowAction label="Delete for good" onClick={() => ctx.remove(r)}>
                <Trash2Icon />
              </RowAction>
            </>
          ) : (
            !ACTIVE.includes(r.status) && (
              <RowAction
                label={
                  archivable.length > 1 ? "Archive with its forks" : "Archive"
                }
                onClick={() => ctx.archive(archivable, true)}
              >
                <ArchiveIcon />
              </RowAction>
            )
          )}
        </span>
      </div>
      {r.forks?.map((f) => (
        <LeafRow key={f.id} r={f} depth={depth + 1} ctx={ctx} fork />
      ))}
    </>
  );
}

function NodeRow({
  n,
  depth,
  ctx,
}: {
  n: SessionNode;
  depth: number;
  ctx: TreeCtx;
}) {
  const open = ctx.isOpen(n);
  const style = n.workItem ? typeStyle(n.workItem.type ?? "") : undefined;
  const icon =
    GROUP_ICONS[n.key.replace(/^older:/, "")] ??
    (n.flow ? (
      <RouteIcon />
    ) : n.type === "automation" ? (
      <CalendarClockIcon />
    ) : (
      style?.icon
    ));
  const color = n.flow
    ? "text-primary"
    : (style?.color ?? "text-muted-foreground");
  const all = leaves(n);
  const archivable = all
    .filter((r) => !r.archived && !ACTIVE.includes(r.status))
    .map((r) => r.id);
  return (
    <div role="treeitem" aria-expanded={open}>
      <div
        tabIndex={0}
        className={cn(
          "group/row flex h-7 cursor-pointer items-center gap-1.5 rounded-md pr-1 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50",
          (n.type === "group" || n.type === "folder") &&
            "text-xs font-semibold tracking-wide text-muted-foreground uppercase",
          n.archived && "opacity-60",
        )}
        style={{ paddingLeft: depth * INDENT + 4 }}
        onClick={() => ctx.toggle(n)}
        onKeyDown={onActivate(() => ctx.toggle(n))}
      >
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
        <span
          className={cn("flex shrink-0 [&>svg]:size-3.5", color)}
          title={n.flow ? `Flow: ${n.flow.status}` : n.workItem?.type}
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate" title={n.label}>
          {n.label}
        </span>
        {n.workItem && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            #{n.workItem.id}
          </span>
        )}
        {n.waiting > 0 && (
          <Badge
            variant="warning"
            className="h-4 shrink-0 px-1 text-[10px]"
            title={`${n.waiting} waiting for you`}
          >
            {n.waiting}
          </Badge>
        )}
        {n.active > 0 && <Spinner className="size-3 shrink-0 text-sky-500" />}
        {n.type === "folder" && (
          <>
            <Badge
              variant="secondary"
              className="h-4 shrink-0 px-1 text-[10px] tabular-nums"
              title={`${all.length} sessions`}
            >
              {all.length}
            </Badge>
            {archivable.length > 0 && (
              <RowAction
                label={`Archive all ${archivable.length}`}
                onClick={() => ctx.archive(archivable, true)}
              >
                <ArchiveIcon />
              </RowAction>
            )}
          </>
        )}
        <span className="hidden shrink-0 items-center group-hover/row:flex group-focus-within/row:flex">
          {n.flow && (
            <RowAction
              label="Open the flow"
              onClick={() => ctx.navigate(`/flows/${n.flow!.id}`)}
            >
              <RouteIcon />
            </RowAction>
          )}
          {n.workItem?.url && (
            <RowAction label="Open" href={n.workItem.url}>
              <ExternalLinkIcon />
            </RowAction>
          )}
          {n.type !== "group" && n.archived && (
            <RowAction
              label="Unarchive all"
              onClick={() =>
                ctx.archive(
                  all.map((r) => r.id),
                  false,
                )
              }
            >
              <ArchiveRestoreIcon />
            </RowAction>
          )}
          {n.type !== "group" &&
            n.type !== "folder" &&
            !n.archived &&
            archivable.length > 0 && (
              <RowAction
                label={`Archive ${archivable.length === 1 ? "its session" : `its ${archivable.length} sessions`}`}
                onClick={() => ctx.archive(archivable, true)}
              >
                <ArchiveIcon />
              </RowAction>
            )}
        </span>
      </div>
      {open && (
        <div role="group">
          {n.runs.map((r) => (
            <LeafRow key={r.id} r={r} depth={depth + 1} ctx={ctx} />
          ))}
          {n.children.map((c) => (
            <NodeRow key={c.key} n={c} depth={depth + 1} ctx={ctx} />
          ))}
          {n.children.length === 0 && n.runs.length === 0 && (
            <div
              className="py-1 text-xs text-muted-foreground"
              style={{ paddingLeft: (depth + 1) * INDENT + 24 }}
            >
              {n.key === "chats" ? "No chats yet." : "Nothing here."}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The sessions tree, kept fresh from run events; call it where it stays mounted so the panel opens without loading. */
export function useSessionsTree(showArchived: boolean) {
  const tree = useLoad<SessionNode[]>(
    `/api/runs/tree${showArchived ? "?archived=1" : ""}`,
  );
  const reloadTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const known = useMemo(() => {
    const m = new Map<string, string>();
    (tree.data ?? []).flatMap(leaves).forEach((r) => m.set(r.id, signature(r)));
    return m;
  }, [tree.data]);

  // Run events stream every transcript change; reload only when a run appears, goes away or changes status, title or archive.
  useEvents("run", (e) => {
    const s = (e.data as { snapshot?: RunSnapshot }).snapshot;
    if (
      s &&
      known.get(s.id) ===
        signature({
          status: s.status,
          title: s.title,
          archived: s.meta.archived,
        })
    ) {
      return;
    }
    reloadTimer.current ??= setTimeout(() => {
      reloadTimer.current = undefined;
      tree.reload();
    }, 500);
  });
  useEffect(() => () => clearTimeout(reloadTimer.current), []);
  return tree;
}

export type SessionsTree = ReturnType<typeof useSessionsTree>;

/** Every chat and agent run as a tree: story > task > runs, general chats, monitoring, automations. */
export function SessionsPanel({
  tree,
  footer,
  prefs,
  update,
  selected,
  navigate,
}: {
  tree: SessionsTree;
  footer?: ReactNode;
  prefs: SessionsPrefs;
  update: UpdateSessionsPrefs;
  selected?: string;
  navigate: (path: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string>();
  const [dragWidth, setDragWidth] = useState<number>();
  const body = useRef<HTMLDivElement>(null);
  const revealed = useRef<string>(undefined);

  const q = filter.trim().toLowerCase();
  const visible = useMemo(
    () => (q ? prune(tree.data ?? [], q) : (tree.data ?? [])),
    [tree.data, q],
  );
  // Tasking holds a whole sprint of estimates: closed unless something there is running or waiting.
  const isOpen = (n: SessionNode): boolean =>
    !!q ||
    (prefs.expanded[n.key] ??
      ((n.type === "group" && n.key !== "tasking") ||
        n.waiting > 0 ||
        n.active > 0));

  useEffect(() => {
    if (!selected || revealed.current === selected || !tree.data) {
      return;
    }
    const path = ancestors(tree.data, selected);
    if (!path) {
      return;
    }
    revealed.current = selected;
    update((p) => ({
      expanded: {
        ...p.expanded,
        ...Object.fromEntries(path.map((n) => [n.key, true])),
      },
    }));
  }, [selected, tree.data, update]);

  useEffect(() => {
    if (selected) {
      body.current
        ?.querySelector(`[data-run="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [selected, tree.data, prefs.expanded]);

  const archive = (ids: string[], archived: boolean): void => {
    setError(undefined);
    post("/api/runs/archive", { ids, archived })
      .then(() => tree.reload())
      .catch((e: Error) => setError(e.message));
  };

  const ctx: TreeCtx = {
    selected,
    isOpen,
    toggle: (n) => {
      const open = isOpen(n);
      update((p) => ({ expanded: { ...p.expanded, [n.key]: !open } }));
    },
    open: (r) => navigate(runPath(r)),
    archive,
    remove: (r) => {
      if (
        !confirm(
          `Delete "${r.title}" and its transcript? This cannot be undone.`,
        )
      ) {
        return;
      }
      del(`/api/runs/${r.id}`)
        .then(() => {
          if (selected === r.id) {
            navigate("/investigate");
          }
          tree.reload();
        })
        .catch((e: Error) => setError(e.message));
    },
    navigate,
  };

  const startResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    const startX = e.clientX;
    const start = prefs.width;
    const sign = prefs.side === "right" ? -1 : 1;
    let latest = start;
    const move = (ev: PointerEvent): void => {
      latest = Math.min(
        MAX_WIDTH,
        Math.max(MIN_WIDTH, start + sign * (ev.clientX - startX)),
      );
      setDragWidth(latest);
    };
    const up = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      setDragWidth(undefined);
      update({ width: latest });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  return (
    <aside
      className={cn(
        "relative flex shrink-0 flex-col bg-sidebar/50",
        prefs.side === "right" ? "border-l" : "border-r",
      )}
      style={{ width: dragWidth ?? prefs.width }}
      aria-label="Sessions"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the sessions panel"
        title="Drag to resize, double-click to reset"
        className={cn(
          "absolute inset-y-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-primary/30",
          prefs.side === "right" ? "-left-1" : "-right-1",
          dragWidth !== undefined && "bg-primary/40",
        )}
        onPointerDown={startResize}
        onDoubleClick={() => update({ width: DEFAULT_PREFS.width })}
      />
      <div className="flex h-14 shrink-0 items-center gap-0.5 border-b pr-2 pl-4">
        <span className="flex-1 text-sm font-semibold">Sessions</span>
        <HeaderButton
          label="All runs, as a table"
          onClick={() => navigate("/runs")}
        >
          <TableIcon />
        </HeaderButton>
        <HeaderButton
          label={prefs.showArchived ? "Hide archived" : "Show archived"}
          pressed={prefs.showArchived}
          onClick={() => update({ showArchived: !prefs.showArchived })}
        >
          <ArchiveIcon />
        </HeaderButton>
        <HeaderButton
          label={`Move to the ${prefs.side === "right" ? "left" : "right"}`}
          onClick={() =>
            update({ side: prefs.side === "right" ? "left" : "right" })
          }
        >
          <ArrowLeftRightIcon />
        </HeaderButton>
        <HeaderButton label="Collapse" onClick={() => update({ open: false })}>
          {prefs.side === "right" ? (
            <PanelRightCloseIcon />
          ) : (
            <PanelLeftCloseIcon />
          )}
        </HeaderButton>
      </div>
      <div className="flex shrink-0 items-center gap-2 p-2">
        <Button
          size="sm"
          className="h-8"
          onClick={() => navigate("/investigate")}
        >
          <PlusIcon /> New chat
        </Button>
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-8 pl-7 text-xs"
            placeholder="Filter"
            aria-label="Filter sessions"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      </div>
      {(error || tree.error) && (
        <div className="px-3 pb-2 text-xs text-destructive">
          {error ?? tree.error}
        </div>
      )}
      <div
        ref={body}
        role="tree"
        className="min-h-0 flex-1 overflow-auto px-1.5 pb-3"
      >
        {!tree.data && tree.loading && (
          <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
            <Spinner className="size-3.5" /> Loading...
          </div>
        )}
        {visible.map((n) => (
          <NodeRow key={n.key} n={n} depth={0} ctx={ctx} />
        ))}
        {q && tree.data && visible.length === 0 && (
          <div className="px-2 py-3 text-xs text-muted-foreground">
            Nothing matches "{filter.trim()}".
          </div>
        )}
      </div>
      {footer}
    </aside>
  );
}
