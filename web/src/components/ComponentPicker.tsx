import { BoxIcon, SearchIcon, XIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export interface ComponentGroup {
  label: string;
  items: string[];
}

const MAX_SHOWN = 50;

/** Filterable list of release pipeline components; the groups (suggested, recent) come first when nothing is typed. */
export function ComponentPicker({
  value,
  components,
  groups,
  loading,
  error,
  onChange,
}: {
  value: string;
  components?: string[];
  groups: ComponentGroup[];
  loading: boolean;
  error?: string;
  onChange: (component: string) => void;
}) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const q = text.trim().toLowerCase();

  if (value) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
        <BoxIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="flex-1 truncate font-medium">{value}</span>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 text-muted-foreground"
          aria-label="Choose another component"
          title="Choose another component"
          onClick={() => onChange('')}
        >
          <XIcon className="size-4" />
        </Button>
      </div>
    );
  }

  const all = components ?? [];
  const shownGroups: ComponentGroup[] = q
    ? [{ label: 'Matching components', items: all.filter((c) => c.toLowerCase().includes(q)).slice(0, MAX_SHOWN) }]
    : [
        ...groups.map((g) => ({ ...g, items: g.items.filter((c) => all.length === 0 || all.includes(c)) })),
        { label: 'All components', items: all.filter((c) => !groups.some((g) => g.items.includes(c))) },
      ];
  const visible = shownGroups.filter((g) => g.items.length);
  const flat = visible.flatMap((g) => g.items);
  const choose = (c: string): void => {
    onChange(c);
    setText('');
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={text}
          placeholder="Search components"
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
            if (e.key === 'ArrowDown' && flat.length) {
              e.preventDefault();
              setActive((i) => (i + 1) % flat.length);
            } else if (e.key === 'ArrowUp' && flat.length) {
              e.preventDefault();
              setActive((i) => (i - 1 + flat.length) % flat.length);
            } else if (e.key === 'Enter' && flat[active]) {
              e.preventDefault();
              choose(flat[active]);
            }
          }}
        />
        {loading && <Spinner className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {flat.length > 0 && (
        <div id={listId} role="listbox" className="max-h-48 overflow-y-auto rounded-md border bg-popover p-1 shadow-sm">
          {visible.map((g) => (
            <div key={g.label} role="group" aria-label={g.label}>
              <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground uppercase">{g.label}</div>
              {g.items.map((c) => {
                const index = flat.indexOf(c);
                return (
                  <div
                    key={`${g.label}-${c}`}
                    role="option"
                    aria-selected={index === active}
                    className={cn('cursor-pointer rounded-sm px-2 py-1.5 font-mono text-sm', index === active && 'bg-accent text-accent-foreground')}
                    onMouseEnter={() => setActive(index)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      choose(c);
                    }}
                  >
                    {c}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
      {q && !loading && flat.length === 0 && <p className="text-xs text-muted-foreground">No component matches "{text.trim()}".</p>}
    </div>
  );
}
