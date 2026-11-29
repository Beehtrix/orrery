import {
  CheckIcon,
  ChevronDownIcon,
  ClipboardCheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  LinkIcon,
  UserCheckIcon,
  UserXIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn, itemRef } from "@/lib/utils";
import { get, put } from "../../api";
import type { WorkItem, WorkItemState } from "../../types";
import { RowContext, STATE_COLORS, copy, escapeHtml, initials, isDone } from "./shared";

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

export function AssigneeSelect({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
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

export function StateSelect({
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
  const change = async (state: string): Promise<void> => {
    if (state === item.state) {
      return;
    }
    setSaving(true);
    try {
      const updated = await put<WorkItem | undefined>(
        `/api/workitems/${item.id}/state`,
        { area, state },
      );
      onChanged({
        ...item,
        ...(updated ?? {}),
        state: updated?.state ?? state,
        stateCategory:
          updated?.stateCategory ??
          states?.find((s) => s.name === state)?.category,
      });
    } catch (e) {
      onError(`${itemRef(item)}: ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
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
            <DropdownMenuItem key={s.name} onSelect={() => void change(s.name)}>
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

export function CopyMenu({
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
