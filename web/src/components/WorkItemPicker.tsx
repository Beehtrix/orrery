import { BookOpenIcon, BugIcon, CircleDotIcon, SearchIcon, SquareCheckBigIcon, XIcon } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { get } from '../api';

export interface WorkItemHit {
  id: number;
  title: string;
  type: string;
  state: string;
  parentId?: number;
  /** How the tracker writes it: AB#12, PROJ-12, #12. */
  key?: string;
}

const SEARCH_DELAY_MS = 300;

const TYPE_ICON: Record<string, ReactNode> = {
  task: <SquareCheckBigIcon className="text-amber-500" />,
  'user story': <BookOpenIcon className="text-sky-500" />,
  bug: <BugIcon className="text-rose-500" />,
};
const typeIcon = (type: string): ReactNode => TYPE_ICON[type.toLowerCase()] ?? <CircleDotIcon className="text-muted-foreground" />;

function HitRow({ hit }: { hit: WorkItemHit }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
      {typeIcon(hit.type)}
      <span className="shrink-0 font-mono text-xs text-muted-foreground">{hit.key ?? hit.id}</span>
      <span className="truncate" title={hit.title}>
        {hit.title}
      </span>
      <Badge variant="outline" className="ml-auto shrink-0 py-0 text-[10px]">
        {hit.state}
      </Badge>
    </span>
  );
}

/** Finds a task, user story or bug of the board by its id or key, or by words of its title. */
export function WorkItemPicker({ area, value, onChange }: { area?: string; value?: WorkItemHit; onChange: (hit?: WorkItemHit) => void }) {
  const [text, setText] = useState('');
  const [hits, setHits] = useState<WorkItemHit[]>([]);
  const [searchedFor, setSearchedFor] = useState('');
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string>();
  const [active, setActive] = useState(0);
  const listId = useId();
  const q = text.trim().replace(/^(ab#|#)/i, '');

  useEffect(() => {
    if (q.length < 2 && !/^\d+$/.test(q)) {
      setHits([]);
      setError(undefined);
      return;
    }
    let stale = false;
    const t = setTimeout(() => {
      setSearching(true);
      get<{ items: WorkItemHit[] }>(`/api/workitems/search?q=${encodeURIComponent(q)}${area ? `&area=${encodeURIComponent(area)}` : ''}`)
        .then((r) => {
          if (!stale) {
            setHits(r.items);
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
  }, [q, area]);

  if (value) {
    return (
      <div className="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
        <HitRow hit={value} />
        <Button variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" aria-label="Choose another work item" title="Choose another work item" onClick={() => onChange(undefined)}>
          <XIcon className="size-4" />
        </Button>
      </div>
    );
  }

  const pick = (hit: WorkItemHit): void => {
    onChange(hit);
    setText('');
    setHits([]);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          autoFocus
          value={text}
          placeholder="Id, key or words of the title"
          className="pl-8"
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && hits.length) {
              e.preventDefault();
              setActive((i) => (i + 1) % hits.length);
            } else if (e.key === 'ArrowUp' && hits.length) {
              e.preventDefault();
              setActive((i) => (i - 1 + hits.length) % hits.length);
            } else if (e.key === 'Enter' && hits[active]) {
              e.preventDefault();
              pick(hits[active]);
            }
          }}
        />
        {searching && <Spinner className="absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />}
      </div>
      {hits.length > 0 && (
        <ul id={listId} role="listbox" className="max-h-56 overflow-y-auto rounded-md border bg-popover p-1 shadow-sm">
          {hits.map((hit, i) => (
            <li
              key={hit.id}
              role="option"
              aria-selected={i === active}
              className={cn('flex cursor-pointer items-center rounded-sm px-2 py-1.5 text-sm', i === active && 'bg-accent text-accent-foreground')}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(hit);
              }}
            >
              <HitRow hit={hit} />
            </li>
          ))}
        </ul>
      )}
      {searchedFor === q && q && !searching && !error && hits.length === 0 && <p className="text-xs text-muted-foreground">No task, user story or bug found for "{q}".</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}
      {!q && <p className="text-xs text-muted-foreground">Pick the task that holds the change, or its user story.</p>}
    </div>
  );
}
