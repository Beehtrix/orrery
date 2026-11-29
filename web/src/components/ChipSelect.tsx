import { CheckIcon, SearchIcon, XIcon } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export interface ChipOption {
  value: string;
  label?: string;
  hint?: string;
  /** Listed first, with a check mark. */
  preferred?: boolean;
}

const MAX_SUGGESTIONS = 50;

/**
 * Multi-select with search: the chosen values are chips you remove with ×, the input filters the options.
 * `custom` turns typed text into a value when it is not in the list (Enter), or returns undefined to refuse it.
 */
export function ChipSelect({
  value,
  onChange,
  options,
  loading,
  error,
  placeholder = 'Search...',
  custom,
  customHint,
  label,
  icon,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  options?: ChipOption[];
  loading?: boolean;
  error?: string;
  placeholder?: string;
  custom?: (typed: string) => string | undefined;
  customHint?: string;
  label: string;
  icon?: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const has = (v: string): boolean => value.some((x) => x.toLowerCase() === v.toLowerCase());
  const byValue = useMemo(() => new Map((options ?? []).map((o) => [o.value.toLowerCase(), o])), [options]);

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
    const matches = (o: ChipOption): boolean => !q || [o.value, o.label, o.hint].some((t) => t?.toLowerCase().includes(q));
    // Names that start with the search first (also after the org/ of a value), then the preferred ones.
    const starts = (o: ChipOption): boolean => !!q && [o.label, o.value, o.value.split('/').pop()].some((t) => t?.toLowerCase().startsWith(q));
    const rank = (o: ChipOption): number => (starts(o) ? 0 : 2) + (o.preferred ? 0 : 1);
    return (options ?? [])
      .filter((o) => !has(o.value) && matches(o))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, MAX_SUGGESTIONS);
  }, [options, query, value]);
  const typed = query.trim() ? custom?.(query.trim()) : undefined;
  const offerTyped = !!typed && !has(typed) && !suggestions.some((o) => o.value.toLowerCase() === typed.toLowerCase());

  const add = (v: string): void => {
    if (v && !has(v)) {
      onChange([...value, v]);
    }
    setQuery('');
    setActive(0);
  };
  const remove = (v: string): void => onChange(value.filter((x) => x !== v));

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    const count = suggestions.length + (offerTyped ? 1 : 0);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (count ? (i + (e.key === 'ArrowDown' ? 1 : count - 1)) % count : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      add(active < suggestions.length ? (suggestions[active]?.value ?? '') : (typed ?? ''));
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'Backspace' && !query && value.length) {
      remove(value[value.length - 1]);
    }
  };

  return (
    <div className="relative min-w-0 flex-1">
      <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-input px-2 py-1 shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30">
        {value.length > 0 && (
          <ul className="contents" aria-label={`Selected ${label}`}>
            {value.map((v) => {
              const o = byValue.get(v.toLowerCase());
              return (
                <li
                  key={v}
                  className="flex items-center gap-1 rounded-md border bg-secondary py-0.5 pr-0.5 pl-1.5 text-xs text-secondary-foreground"
                  title={o?.hint ? `${v}: ${o.hint}` : v}
                >
                  {icon && <span className="text-muted-foreground [&>svg]:size-3">{icon}</span>}
                  <span className={cn(!o?.label && 'font-mono')}>{o?.label ?? v}</span>
                  {o?.label && o.label !== v && <span className="font-mono text-[10px] text-muted-foreground">{v}</span>}
                  <button
                    type="button"
                    data-slot="chip-remove"
                    aria-label={`Remove ${o?.label ?? v}`}
                    className="ml-0.5 grid size-4 place-items-center rounded-sm text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => remove(v)}
                  >
                    <XIcon className="size-3" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <span className="flex min-w-40 flex-1 items-center gap-1.5">
          {!value.length && <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />}
          <input
            data-slot="combobox-input"
            className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            placeholder={value.length ? 'Add another...' : placeholder}
            aria-label={`Search ${label}`}
            value={query}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={onKeyDown}
          />
          {loading && <Spinner className="size-3.5 shrink-0 text-muted-foreground" />}
        </span>
      </div>
      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className="absolute z-30 mt-1 max-h-72 w-full overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          {suggestions.map((o, i) => (
            <div
              key={o.value}
              role="option"
              aria-selected={i === active}
              className={cn('flex cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-sm', i === active && 'bg-accent')}
              // Keeps the input focused so the click lands before onBlur closes the list.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => add(o.value)}
            >
              <span className="mt-0.5 size-3.5 shrink-0 text-primary">{o.preferred && <CheckIcon className="size-3.5" />}</span>
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-2">
                  <span className="font-medium">{o.label ?? o.value}</span>
                  {o.label && o.label !== o.value && <span className="truncate font-mono text-xs text-muted-foreground">{o.value}</span>}
                </span>
                {o.hint && <span className="truncate text-xs text-muted-foreground">{o.hint}</span>}
              </span>
            </div>
          ))}
          {offerTyped && (
            <div
              role="option"
              aria-selected={active === suggestions.length}
              className={cn('cursor-pointer rounded-sm px-2 py-1.5 text-sm', active === suggestions.length && 'bg-accent')}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(suggestions.length)}
              onClick={() => add(typed!)}
            >
              Add <span className="font-mono">{typed}</span>
            </div>
          )}
          {!suggestions.length && !offerTyped && (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              {error
                ? `Could not load the list: ${error}${customHint ? ` ${customHint}` : ''}`
                : loading
                  ? 'Loading...'
                  : query
                    ? `Nothing matches.${customHint ? ` ${customHint}` : ''}`
                    : options?.length
                      ? 'Everything is selected.'
                      : (customHint ?? 'Nothing to pick from.')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
