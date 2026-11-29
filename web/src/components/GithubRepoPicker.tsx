import { ArchiveIcon, FolderGitIcon, LockIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { get, timeAgo } from '../api';
import type { RepoConfig } from '../types';

export interface GithubRepo {
  fullName: string;
  name: string;
  owner: string;
  url: string;
  description?: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  defaultBranch: string;
  pushedAt?: string;
}

const MAX_SHOWN = 200;
const norm = (u: string): string =>
  u
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');

/** Lists the repositories of the signed-in GitHub account so several can be added at once. */
export function GithubRepoPicker({ existing, onAdd, onClose }: { existing: RepoConfig[]; onAdd: (repos: RepoConfig[]) => void; onClose: () => void }) {
  const [repos, setRepos] = useState<GithubRepo[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const [owner, setOwner] = useState('');
  const [hideArchived, setHideArchived] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const load = (refresh: boolean): void => {
    setLoading(true);
    setError(undefined);
    get<GithubRepo[]>(`/api/github/repos${refresh ? '?refresh=1' : ''}`)
      .then(setRepos)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => load(false), []);

  const added = useMemo(() => new Set(existing.map((r) => norm(r.url))), [existing]);
  const owners = useMemo(() => [...new Set((repos ?? []).map((r) => r.owner))].sort(), [repos]);
  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (repos ?? []).filter(
      (r) =>
        (!owner || r.owner === owner) &&
        (!hideArchived || !r.archived) &&
        (!q || r.fullName.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q)),
    );
  }, [repos, search, owner, hideArchived]);
  const shown = matches.slice(0, MAX_SHOWN);
  const toggle = (fullName: string): void => {
    const next = new Set(selected);
    if (next.has(fullName)) {
      next.delete(fullName);
    } else {
      next.add(fullName);
    }
    setSelected(next);
  };

  const add = (): void => {
    const names = new Set(existing.map((r) => r.name.toLowerCase()));
    const picked = (repos ?? []).filter((r) => selected.has(r.fullName));
    onAdd(
      picked.map((r) => {
        // Repository names must stay unique; prefix the owner when two owners share a name.
        const name =
          names.has(r.name.toLowerCase()) || picked.some((o) => o !== r && o.name.toLowerCase() === r.name.toLowerCase()) ? `${r.owner}-${r.name}` : r.name;
        names.add(name.toLowerCase());
        return { name, url: r.url };
      }),
    );
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-64 flex-1">
          <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input autoFocus className="pl-9" placeholder="Search repositories..." value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <NativeSelect className="w-52" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">All owners</option>
          {owners.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </NativeSelect>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Switch checked={hideArchived} onCheckedChange={setHideArchived} /> Hide archived
        </label>
        <Button variant="ghost" size="icon-sm" aria-label="Reload from GitHub" title="Reload from GitHub" disabled={loading} onClick={() => load(true)}>
          {loading ? <Spinner /> : <RefreshCwIcon />}
        </Button>
      </div>
      {error && <div className="error">{error}</div>}
      {!repos && loading && (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Spinner /> Loading your GitHub repositories...
        </div>
      )}
      {repos && (
        <div className="flex max-h-[420px] flex-col gap-px overflow-auto rounded-md border bg-background p-1">
          {shown.map((r) => {
            const isAdded = added.has(norm(r.url));
            const isOn = isAdded || selected.has(r.fullName);
            return (
              <label
                key={r.fullName}
                className={cn(
                  'flex cursor-pointer items-start gap-3 rounded-md px-2.5 py-2 hover:bg-accent',
                  isOn && !isAdded && 'bg-accent/60',
                  isAdded && 'cursor-default opacity-60',
                )}
              >
                <Checkbox className="mt-0.5" checked={isOn} disabled={isAdded} onCheckedChange={() => toggle(r.fullName)} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm">
                    <span className="text-muted-foreground">{r.owner}/</span>
                    <span className="font-medium">{r.name}</span>
                    {r.private && (
                      <Badge variant="outline" className="py-0">
                        <LockIcon /> private
                      </Badge>
                    )}
                    {r.archived && (
                      <Badge variant="secondary" className="py-0">
                        <ArchiveIcon /> archived
                      </Badge>
                    )}
                    {r.fork && (
                      <Badge variant="secondary" className="py-0">
                        fork
                      </Badge>
                    )}
                    {isAdded && <Badge variant="success">added</Badge>}
                  </div>
                  {r.description && <span className="truncate text-xs text-muted-foreground">{r.description}</span>}
                </div>
                {r.pushedAt && <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">{timeAgo(Date.parse(r.pushedAt))}</span>}
              </label>
            );
          })}
          {shown.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">No repository matches.</p>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">
          <FolderGitIcon className="mr-1 inline size-3.5" />
          {repos
            ? `${matches.length} of ${repos.length} repositories${matches.length > MAX_SHOWN ? ` (first ${MAX_SHOWN} shown, refine the search)` : ''}`
            : ''}
        </span>
        <div className="ml-auto flex gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!selected.size} onClick={add}>
            Add {selected.size || ''} {selected.size === 1 ? 'repository' : 'repositories'}
          </Button>
        </div>
      </div>
    </div>
  );
}
