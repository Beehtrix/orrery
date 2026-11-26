import {
  BookOpenIcon,
  BugIcon,
  CircleDotIcon,
  SearchIcon,
  SquareCheckBigIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { get } from "../api";

export interface WorkItemHit {
  id: number;
  title: string;
  type: string;
  state?: string;
  parentId?: number;
  /** How the tracker writes it: AB#12, PROJ-12, #12. */
  key?: string;
  parentTitle?: string;
  /** Why it is suggested, e.g. "deployed 2d ago". */
  hint?: string;
  /** The work item in the tracker. */
  url?: string;
}

export interface WorkItemGroup {
  label: string;
  items: WorkItemHit[];
}

const SEARCH_DELAY_MS = 300;

const TYPE_ICON: Record<string, ReactNode> = {
  task: <SquareCheckBigIcon className="text-amber-500" />,
  "user story": <BookOpenIcon className="text-sky-500" />,
  bug: <BugIcon className="text-rose-500" />,
};
const typeIcon = (type: string): ReactNode =>
  TYPE_ICON[type.toLowerCase()] ?? (
    <CircleDotIcon className="text-muted-foreground" />
  );

function HitRow({ hit }: { hit: WorkItemHit }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
      {typeIcon(hit.type)}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {hit.key ?? hit.id}
          </span>
          <span className="truncate" title={hit.title}>
            {hit.title}
          </span>
        </span>
        {hit.parentTitle && (
          <span
            className="truncate text-xs text-muted-foreground"
            title={hit.parentTitle}
          >
            {hit.parentId ? `#${hit.parentId} ` : ""}
            {hit.parentTitle}
          </span>
        )}
      </span>
      {hit.hint && (
        <span className="shrink-0 text-xs text-muted-foreground">
          {hit.hint}
        </span>
      )}
      {hit.state && (
        <Badge variant="outline" className="shrink-0 py-0 text-[10px]">
          {hit.state}
        </Badge>
      )}
    </span>
  );
}

/** Suggests, or finds by id, key or title words, the task, user story or bug a deployment ships. */
export function WorkItemPicker({
  area,
  value,
  suggestions = [],
  loadingSuggestions = false,
  onChange,
  accept,
  placeholder = "Search by id, key or words of the title",
  noun = "task, user story or bug",
  emptyHint = "Nothing to suggest yet. Search for the task that holds the change, or its user story.",
  autoFocus,
}: {
  area?: string;
  value?: WorkItemHit;
  suggestions?: WorkItemGroup[];
  loadingSuggestions?: boolean;
  onChange: (hit?: WorkItemHit) => void;
  /** Keeps only the work items that can be picked here, in suggestions and search results. */
  accept?: (hit: WorkItemHit) => boolean;
  placeholder?: string;
  /** What is searched for, in the "nothing found" message. */
  noun?: string;
  /** Shown when there is nothing to suggest and nothing typed yet. */
  emptyHint?: string;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  const [hits, setHits] = useState<WorkItemHit[]>([]);
  const [searchedFor, setSearchedFor] = useState("");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  const [active, setActive] = useState(0);
  const listId = useId();
  const q = text.trim().replace(/^(ab#|#)/i, "");
  const searchable = q.length >= 2 || /^\d+$/.test(q);

  useEffect(() => {
    if (!searchable) {
      setHits([]);
      setError(undefined);
      return;
    }
    let stale = false;
    const t = setTimeout(() => {
      setSearching(true);
      get<{ items: WorkItemHit[] }>(
        `/api/workitems/search?q=${encodeURIComponent(q)}${area ? `&area=${encodeURIComponent(area)}` : ""}`,
      )
        .then((r) => {
          if (!stale) {
            setHits(accept ? r.items.filter(accept) : r.items);
            setSearchedFor(q);
            setActive(0);
            setError(undefined);
          }
        })
        .catch((e: Error) => !stale && setError(e.message))
        .finally(() => !stale && setSearching(false));
    }, SEARCH_DELAY_MS);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, area, searchable]);

  if (value) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
        <HitRow hit={{ ...value, hint: undefined }} />
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 text-muted-foreground"
          aria-label="Choose another work item"
          title="Choose another work item"
          onClick={() => onChange(undefined)}
        >
          <XIcon className="size-4" />
        </Button>
      </div>
    );
  }

  const groups = searchable
    ? [{ label: "Search results", items: hits }]
    : suggestions
        .map((g) => ({
          ...g,
          items: accept ? g.items.filter(accept) : g.items,
        }))
        .filter((g) => g.items.length);
  const flat = groups.flatMap((g) => g.items);
  const pick = (hit: WorkItemHit): void => {
    onChange(hit);
    setText("");
    setHits([]);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={text}
          placeholder={placeholder}
          autoFocus={autoFocus}
          className="pl-8"
          role="combobox"
          aria-expanded={flat.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && flat.length) {
              e.preventDefault();
              setActive((i) => (i + 1) % flat.length);
            } else if (e.key === "ArrowUp" && flat.length) {
              e.preventDefault();
              setActive((i) => (i - 1 + flat.length) % flat.length);
            } else if (e.key === "Enter" && flat[active]) {
              e.preventDefault();
              pick(flat[active]);
            }
          }}
        />
        {(searching || (!searchable && loadingSuggestions)) && (
          <Spinner className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        )}
      </div>
      {flat.length > 0 && (
        <div
          id={listId}
          role="listbox"
          className="max-h-60 overflow-y-auto rounded-md border bg-popover p-1 shadow-sm"
        >
          {groups.map((g) => (
            <div key={g.label} role="group" aria-label={g.label}>
              <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground uppercase">
                {g.label}
              </div>
              {g.items.map((hit) => {
                const index = flat.indexOf(hit);
                return (
                  <div
                    key={`${g.label}-${hit.key ?? hit.id}`}
                    role="option"
                    aria-selected={index === active}
                    className={cn(
                      "flex cursor-pointer items-center rounded-sm px-2 py-1.5 text-sm",
                      index === active && "bg-accent text-accent-foreground",
                    )}
                    onMouseEnter={() => setActive(index)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pick(hit);
                    }}
                  >
                    <HitRow hit={hit} />
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
      {searchable &&
        searchedFor === q &&
        !searching &&
        !error &&
        hits.length === 0 && (
          <p className="text-xs text-muted-foreground">
            No {noun} found for "{q}".
          </p>
        )}
      {!searchable && !loadingSuggestions && flat.length === 0 && (
        <p className="text-xs text-muted-foreground">{emptyHint}</p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
