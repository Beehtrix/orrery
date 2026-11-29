import { CheckIcon, LockIcon, SearchIcon, XIcon } from 'lucide-react';
import { type KeyboardEvent, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

export interface GithubRepoOption {
  fullName: string;
  owner: string;
  description?: string;
  private: boolean;
  archived: boolean;
}

const MAX_SUGGESTIONS = 30;
const split = (v: string): string[] =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Searchable multi-select of GitHub repositories; the value stays the comma-separated owner/repo list. Typing owner/repo and Enter adds a repository that is not listed. */
export function GithubRepoSelect({
  value,
  onChange,
  repos,
  orgs,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  repos?: GithubRepoOption[];
  orgs: string[];
  placeholder?: string;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = split(value);
  const has = (name: string): boolean => selected.some((s) => s.toLowerCase() === name.toLowerCase());

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const inOrgs = (r: GithubRepoOption): boolean => !orgs.length || orgs.some((o) => o.toLowerCase() === r.owner.toLowerCase());
    const list = (repos ?? []).filter((r) => !r.archived && !has(r.fullName) && (!q || r.fullName.toLowerCase().includes(q)));
    // The monitored organizations first, then exact name matches.
    const rank = (r: GithubRepoOption): number => (inOrgs(r) ? 0 : 2) + (q && r.fullName.toLowerCase().split('/')[1] === q ? 0 : 1);
    return list.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SUGGESTIONS);
  }, [repos, query, orgs, value]);

  const add = (name: string): void => {
    if (name && !has(name)) {
      onChange([...selected, name].join(', '));
    }
    setQuery('');
    setActive(0);
  };
  const remove = (name: string): void => onChange(selected.filter((s) => s !== name).join(', '));

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.max(0, Math.min(suggestions.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const typed = query.trim();
      add(suggestions[active]?.fullName ?? (/^[\w.-]+\/[\w.-]+$/.test(typed) ? typed : ''));
    } else if (e.key === 'Escape') {
      setOpen(false);
    } else if (e.key === 'Backspace' && !query && selected.length) {
      remove(selected[selected.length - 1]);
    }
  };

  return (
    <div className="relative min-w-0 flex-1">
      <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-input px-2 py-1 shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30">
        {selected.map((s) => (
          <Badge key={s} variant="secondary" className="gap-1 py-0.5">
            {s}
            <button
              type="button"
              data-slot="chip-remove"
              aria-label={`Remove ${s}`}
              className="rounded-sm opacity-70 hover:opacity-100"
              onClick={() => remove(s)}
            >
              <XIcon className="size-3" />
            </button>
          </Badge>
        ))}
        <input
          data-slot="combobox-input"
          className="h-7 min-w-32 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          placeholder={selected.length ? 'Add another...' : (placeholder ?? 'Search repositories...')}
          value={query}
          role="combobox"
          aria-expanded={open}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
      </div>
      {open && (repos !== undefined || query) && (
        <div role="listbox" className="absolute z-30 mt-1 max-h-72 w-full overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
          {suggestions.map((r, i) => (
            <div
              key={r.fullName}
              role="option"
              aria-selected={i === active}
              className={cn('flex cursor-pointer flex-col rounded-sm px-2 py-1.5 text-sm', i === active && 'bg-accent')}
              // Keeps the input focused so the click lands before onBlur closes the list.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => add(r.fullName)}
            >
              <span className="flex items-center gap-1.5">
                <span className="text-muted-foreground">{r.owner}/</span>
                <span className="font-medium">{r.fullName.slice(r.owner.length + 1)}</span>
                {r.private && <LockIcon className="size-3 text-muted-foreground" />}
              </span>
              {r.description && <span className="truncate text-xs text-muted-foreground">{r.description}</span>}
            </div>
          ))}
          {!suggestions.length && (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              {repos === undefined
                ? 'GitHub repositories are not loaded: type owner/repo and press Enter.'
                : /\//.test(query)
                  ? 'Not in your repositories: press Enter to add it anyway.'
                  : 'No repository matches.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Toggle list of the GitHub organizations of the signed-in user; chosen organizations that are not listed stay selectable. */
export function GithubOrgSelect({ value, onChange, orgs }: { value: string[]; onChange: (v: string[]) => void; orgs?: string[] }) {
  const [extra, setExtra] = useState('');
  const all = [...new Set([...(orgs ?? []), ...value])].sort((a, b) => a.localeCompare(b));
  const toggle = (o: string): void => onChange(value.includes(o) ? value.filter((v) => v !== o) : [...value, o]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1.5">
        {all.map((o) => (
          <Button key={o} size="sm" variant={value.includes(o) ? 'default' : 'outline'} aria-pressed={value.includes(o)} onClick={() => toggle(o)}>
            {value.includes(o) && <CheckIcon />} {o}
          </Button>
        ))}
        {!all.length && <span className="text-xs text-muted-foreground">No organization found.</span>}
      </div>
      {orgs === undefined && (
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            placeholder="Organization name, then Enter"
            value={extra}
            onChange={(e) => setExtra(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && extra.trim()) {
                e.preventDefault();
                onChange([...new Set([...value, extra.trim()])]);
                setExtra('');
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
