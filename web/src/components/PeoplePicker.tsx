import { SearchIcon, UserIcon, XIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { get } from "../api";
import type { PersonRef, TrackerArea } from "../types";

const SEARCH_DELAY_MS = 250;

/** Picks users from the work tracker's directory; people are never typed by hand. */
export function PeoplePicker({
  area,
  board,
  value,
  onChange,
  placeholder = "Search people by name or e-mail",
}: {
  /** Saved board to search in. */
  area?: string;
  /** Board being edited (maybe not saved yet): searched by its tracker and organization. */
  board?: Pick<TrackerArea, "provider" | "organization" | "project">;
  value: PersonRef[];
  onChange: (people: PersonRef[]) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState("");
  const [results, setResults] = useState<PersonRef[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  const [active, setActive] = useState(0);
  const [searchedFor, setSearchedFor] = useState("");
  const listId = useId();
  const q = text.trim();
  const scope = board?.organization
    ? `&provider=${encodeURIComponent(board.provider)}&organization=${encodeURIComponent(board.organization)}&project=${encodeURIComponent(board.project)}`
    : area
      ? `&area=${encodeURIComponent(area)}`
      : "";

  useEffect(() => {
    if (q.length < 2) {
      setResults([]);
      setError(undefined);
      return;
    }
    let stale = false;
    const t = setTimeout(() => {
      setSearching(true);
      get<{ people: PersonRef[] }>(
        `/api/people?q=${encodeURIComponent(q)}${scope}`,
      )
        .then((r) => {
          if (!stale) {
            setResults(r.people);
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
  }, [q, scope]);

  const chosen = (p: PersonRef): boolean =>
    value.some((v) => v.email.toLowerCase() === p.email.toLowerCase());
  const options = results.filter((p) => !chosen(p));
  const add = (p: PersonRef): void => {
    onChange([...value, p]);
    setText("");
    setResults([]);
  };
  const remove = (p: PersonRef): void =>
    onChange(value.filter((v) => v.email !== p.email));

  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Selected people">
          {value.map((p) => (
            <li
              key={p.email}
              className="flex items-center gap-1.5 rounded-full border bg-muted/40 py-0.5 pr-0.5 pl-2.5 text-xs"
              title={p.email}
            >
              <UserIcon className="size-3 text-muted-foreground" />
              {p.name}
              <Button
                variant="ghost"
                size="icon"
                className="size-5 rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                aria-label={`Remove ${p.name}`}
                title={`Remove ${p.name}`}
                onClick={() => remove(p)}
              >
                <XIcon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={text}
          placeholder={placeholder}
          className="pl-8"
          role="combobox"
          aria-expanded={options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && options.length) {
              e.preventDefault();
              setActive((i) => (i + 1) % options.length);
            } else if (e.key === "ArrowUp" && options.length) {
              e.preventDefault();
              setActive((i) => (i - 1 + options.length) % options.length);
            } else if (e.key === "Enter" && options[active]) {
              e.preventDefault();
              add(options[active]);
            } else if (e.key === "Escape" && text) {
              e.stopPropagation();
              setText("");
            } else if (e.key === "Backspace" && !text && value.length) {
              remove(value[value.length - 1]);
            }
          }}
        />
        {searching && (
          <Spinner className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        )}
      </div>
      {options.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="max-h-48 overflow-y-auto rounded-md border bg-popover p-1 shadow-sm"
        >
          {options.map((p, i) => (
            <li
              key={p.email}
              role="option"
              aria-selected={i === active}
              className={cn(
                "flex cursor-pointer flex-col rounded-sm px-2 py-1.5 text-sm",
                i === active && "bg-accent text-accent-foreground",
              )}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                add(p);
              }}
            >
              <span className="font-medium">{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.email}</span>
            </li>
          ))}
        </ul>
      )}
      {searchedFor === q &&
        q.length >= 2 &&
        !error &&
        results.length > 0 &&
        options.length === 0 && (
          <p className="text-xs text-muted-foreground">
            Everyone found is already selected.
          </p>
        )}
      {searchedFor === q && q.length >= 2 && !error && results.length === 0 && (
        <p className="text-xs text-muted-foreground">No one found for "{q}".</p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
