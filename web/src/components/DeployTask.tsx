import { CheckIcon, ExternalLinkIcon, PlusIcon, SquareCheckBigIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { itemRef } from '@/lib/utils';
import { get, post, useLoad } from '../api';
import type { DeployEnv } from '../pages/deployments/shared';
import type { WorkItemSnapshot } from '../types';
import { type WorkItemHit, WorkItemPicker } from './WorkItemPicker';

/** Same convention as server/deploy/releases.ts, so the sprint lists the new task as waiting for this release. */
export const deployTaskTitle = (env: DeployEnv): string => `Deploy to ${env}`;

export const isTask = (hit: Pick<WorkItemHit, 'type'>): boolean => hit.type.toLowerCase() === 'task';
const CLOSED = /^(done|closed|removed|completed|resolved)$/i;

interface DeployTaskView {
  parent: WorkItemHit;
  existing?: WorkItemHit;
  title: string;
}

const areaQuery = (area?: string, first = '&'): string => (area ? `${first}area=${encodeURIComponent(area)}` : '');

function createTask(parent: WorkItemHit, title: string, assignToMe: boolean, area?: string): Promise<WorkItemHit> {
  return post<WorkItemHit>(`/api/workitems/${parent.id}/tasks`, { title, assignToMe, area });
}

function TaskLine({ hit }: { hit: WorkItemHit }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <SquareCheckBigIcon className="size-4 shrink-0 text-amber-500" />
      <span className="shrink-0 font-mono text-xs text-muted-foreground">{hit.id}</span>
      <span className="truncate">{hit.title}</span>
      {hit.state && (
        <Badge variant="outline" className="shrink-0 py-0 text-[10px]">
          {hit.state}
        </Badge>
      )}
    </span>
  );
}

/**
 * A user story or bug was picked: offers its "Deploy to <env>" task, or creates it in one click,
 * so the release is tracked on the task like the ones the team's stories get automatically.
 */
export function DeployTaskOffer({
  item,
  env,
  area,
  onUse,
  onCustomize,
}: {
  item: WorkItemHit;
  env: DeployEnv;
  area?: string;
  onUse: (task: WorkItemHit, created: boolean) => void;
  onCustomize: (parent: WorkItemHit) => void;
}) {
  const [view, setView] = useState<DeployTaskView>();
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    setView(undefined);
    setError(undefined);
    let stale = false;
    get<DeployTaskView>(`/api/workitems/${item.id}/deploy-task?env=${env}${areaQuery(area)}`)
      .then((v) => !stale && setView(v))
      .catch((e: Error) => !stale && setError(e.message));
    return () => {
      stale = true;
    };
  }, [item.id, env, area]);

  const create = async (): Promise<void> => {
    if (!view) {
      return;
    }
    setCreating(true);
    setError(undefined);
    try {
      onUse(await createTask(view.parent, view.title, true, area), true);
    } catch (e) {
      setError((e as Error).message);
      setCreating(false);
    }
  };

  if (error) {
    return <p className="text-xs text-destructive">Could not look for its deploy task: {error}</p>;
  }
  if (!view) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3" /> Looking for its {deployTaskTitle(env)} task...
      </p>
    );
  }
  const open = view.existing && !CLOSED.test(view.existing.state ?? '');
  return (
    <div className="flex flex-col gap-2 rounded-md border border-dashed border-primary/40 bg-primary/5 p-3 text-sm">
      {view.existing ? (
        <>
          <p className="text-xs text-muted-foreground">
            {open
              ? 'Track this release on the deploy task of the story:'
              : 'The story already had this deploy task; it is closed, but you can track this release on it again:'}
          </p>
          <div className="flex items-center gap-2">
            <TaskLine hit={view.existing} />
            <Button size="sm" variant={open ? 'default' : 'outline'} onClick={() => onUse(view.existing!, false)}>
              <CheckIcon /> Use this task
            </Button>
          </div>
          {!open && (
            <Button variant="link" size="sm" className="h-auto self-start p-0 text-xs" onClick={() => onCustomize(view.parent)}>
              Create a new task instead
            </Button>
          )}
        </>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <p className="min-w-0 flex-1">
              <span className="font-medium">No {view.title} task</span> <span className="text-muted-foreground">under {itemRef(view.parent)} yet.</span>
            </p>
            <Button size="sm" disabled={creating} onClick={() => void create()}>
              {creating ? <Spinner /> : <PlusIcon />} Create {view.title}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Created in the story's sprint and area, assigned to you, then picked for this release.{' '}
            <Button variant="link" size="sm" className="h-auto p-0 text-xs" disabled={creating} onClick={() => onCustomize(view.parent)}>
              Change the title or assignee
            </Button>
          </p>
        </>
      )}
    </div>
  );
}

/** Creates a task under a user story or bug without leaving the dialog; the title follows the environment until edited. */
export function NewTaskForm({
  env,
  area,
  parent: initialParent,
  onDone,
  onCancel,
}: {
  env: DeployEnv;
  area?: string;
  parent?: WorkItemHit;
  /** The task to use; `created` is false when an existing task was picked instead. */
  onDone: (task: WorkItemHit, created: boolean) => void;
  onCancel: () => void;
}) {
  const [parent, setParent] = useState<WorkItemHit | undefined>(initialParent);
  const [title, setTitle] = useState(deployTaskTitle(env));
  const [edited, setEdited] = useState(false);
  const [assignToMe, setAssignToMe] = useState(true);
  const [existing, setExisting] = useState<WorkItemHit>();
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const sprint = useLoad<WorkItemSnapshot>(`/api/workitems${areaQuery(area, '?')}`);
  const stories: WorkItemHit[] = (sprint.data?.items ?? [])
    .filter((w) => !isTask(w) && !w.context && !CLOSED.test(w.state))
    .map((w) => ({ id: w.id, title: w.title, type: w.type, state: w.state }));

  useEffect(() => {
    if (!edited) {
      setTitle(deployTaskTitle(env));
    }
  }, [env, edited]);

  // Warns before creating a second deploy task under the same story.
  useEffect(() => {
    setExisting(undefined);
    setChecking(false);
    if (!parent) {
      return;
    }
    let stale = false;
    setChecking(true);
    get<DeployTaskView>(`/api/workitems/${parent.id}/deploy-task?env=${env}${areaQuery(area)}`)
      .then((v) => !stale && setExisting(v.existing && !CLOSED.test(v.existing.state ?? '') ? v.existing : undefined))
      .catch(() => undefined)
      .finally(() => !stale && setChecking(false));
    return () => {
      stale = true;
    };
  }, [parent, env, area]);

  const duplicate = !!existing && title.trim().toLowerCase() === existing.title.trim().toLowerCase();
  const canCreate = !!parent && !!title.trim() && !saving && !checking;
  const selectExisting = (): void => existing && onDone({ ...existing, parentId: parent?.id, parentTitle: parent?.title }, false);

  const create = async (): Promise<void> => {
    if (!parent || !canCreate) {
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      onDone(await createTask(parent, title.trim(), assignToMe, area), true);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-md border bg-muted/30 p-3">
      <div className="flex items-center justify-between">
        <h4 className="flex items-center gap-2 text-sm font-medium">
          <PlusIcon className="size-4 text-primary" /> New task
        </h4>
        <Button variant="ghost" size="sm" className="h-7 text-muted-foreground" disabled={saving} onClick={onCancel}>
          Back to search
        </Button>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">Under the user story or bug</span>
        <WorkItemPicker
          area={area}
          value={parent}
          onChange={setParent}
          accept={(h) => !isTask(h)}
          suggestions={[{ label: 'This sprint', items: stories }]}
          loadingSuggestions={sprint.loading}
          placeholder="Search the user story by id, key or title"
          noun="user story or bug"
          emptyHint="No open user story in this sprint. Search for it by id, key or title."
          autoFocus={!parent}
        />
      </div>
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">Title</span>
        <Input
          value={title}
          maxLength={255}
          onChange={(e) => {
            setTitle(e.target.value);
            setEdited(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (duplicate) {
                selectExisting();
              } else {
                void create();
              }
            }
          }}
        />
      </label>
      {duplicate && existing && (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs">
          {parent && itemRef(parent)} already has an open <span className="font-medium">{existing.title}</span> task, {itemRef(existing)}. Use it to avoid a
          duplicate.
        </p>
      )}
      <div className="flex items-center gap-2">
        <label className="flex flex-1 items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={assignToMe} onCheckedChange={(v) => setAssignToMe(v === true)} /> Assign to me
        </label>
        {duplicate && existing ? (
          <>
            <Button size="sm" variant="outline" disabled={!canCreate} onClick={() => void create()}>
              {saving ? <Spinner /> : <PlusIcon />} Create anyway
            </Button>
            <Button size="sm" disabled={saving} onClick={selectExisting}>
              <CheckIcon /> Use {itemRef(existing)}
            </Button>
          </>
        ) : (
          <Button size="sm" disabled={!canCreate} onClick={() => void create()}>
            {saving || checking ? <Spinner /> : <PlusIcon />} Create and use
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">The task goes in the sprint and area of its user story.</p>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** Confirms a task created from the dialog, with its link in the tracker. */
export function CreatedTaskNote({ task }: { task: WorkItemHit }) {
  return (
    <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
      <CheckIcon className="size-3.5" /> Created {itemRef(task)}
      {task.parentId ? ` under #${task.parentId}` : ''}.
      {task.url && (
        <a href={task.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1">
          Open <ExternalLinkIcon className="size-3" />
        </a>
      )}
    </p>
  );
}
