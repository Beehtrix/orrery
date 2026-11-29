import { PencilIcon, SaveIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { put, useLoad } from "../../../api";
import type { SettingsView } from "../../../types";
import { DONE_STATES, Flow, PrMode, Templates } from "../shared";
import { FlowTaskList, PrModeChoice, TaskRow, previewSteps } from "../Tasks";

/** Edits a flow, also while it runs: add, remove and reorder tasks, change the pull request mode. */
export function EditFlowDialog({
  flow,
  open,
  onClose,
  onSaved,
}: {
  flow: Flow;
  open: boolean;
  onClose: () => void;
  onSaved: (f: Flow) => void;
}) {
  const storyTasks = useLoad<{ id: number; title: string; state: string }[]>(
    open ? `/api/flows/${flow.id}/story-tasks` : undefined,
  );
  const settings = useLoad<SettingsView>(open ? "/api/settings" : undefined);
  const templates = useLoad<Templates>(
    open ? "/api/flows/templates" : undefined,
  );
  const repos = settings.data?.repos.map((r) => r.name) ?? [];
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [prMode, setPrMode] = useState<PrMode>(flow.prMode ?? "per-task");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) {
      return;
    }
    const started = new Set(
      flow.steps
        .filter((s) => s.status !== "pending" && s.taskId !== undefined)
        .map((s) => s.taskId),
    );
    const inFlow: TaskRow[] = flow.tasks.map((t) => ({
      ...t,
      picked: true,
      done: false,
      started: started.has(t.id),
    }));
    const others: TaskRow[] = (storyTasks.data ?? [])
      .filter((t) => !flow.tasks.some((x) => x.id === t.id))
      .map((t) => ({
        id: t.id,
        title: t.title,
        repo: flow.tasks[0]?.repo ?? repos[0] ?? "",
        picked: false,
        done: DONE_STATES.test(t.state),
      }));
    setTasks([...inFlow, ...others]);
    setPrMode(flow.prMode ?? "per-task");
    setError(undefined);
    // Rebuilt when the dialog opens or the story tasks arrive, not on every flow refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, storyTasks.data, settings.data]);
  const template = flow.template ?? [];
  const preview = useMemo(
    () =>
      template.length && templates.data
        ? previewSteps(template, tasks, prMode, templates.data.kinds)
        : [],
    [template, tasks, prMode, templates.data],
  );
  const save = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      onSaved(
        await put<Flow>(`/api/flows/${flow.id}/tasks`, {
          tasks: tasks
            .filter((t) => t.picked)
            .map(({ id, title, repo }) => ({ id, title, repo })),
          prMode,
        }),
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PencilIcon className="size-5 text-primary" /> Edit flow
          </DialogTitle>
          <DialogDescription>{flow.name}</DialogDescription>
        </DialogHeader>
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Tasks, in the order they run</h3>
          <p className="text-xs text-muted-foreground">
            Check a task to add it, uncheck it to remove its steps that did not
            start, drag to reorder. Finished steps stay as they are. A task
            whose agent is running cannot be removed: stop or skip that step
            first.
          </p>
          {storyTasks.loading && !storyTasks.data && (
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner /> Loading the story's tasks...
            </span>
          )}
          {storyTasks.error && (
            <span className="text-xs text-amber-600 dark:text-amber-300">
              Could not load the story's other tasks ({storyTasks.error}); you
              can still reorder or remove tasks.
            </span>
          )}
          <FlowTaskList tasks={tasks} onChange={setTasks} repos={repos} />
        </section>
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Pull requests</h3>
          <PrModeChoice
            value={prMode}
            onChange={setPrMode}
            storyId={flow.story.id}
          />
        </section>
        {preview.length > 0 && (
          <section className="flex flex-col gap-1 rounded-md border bg-muted/30 p-3 text-xs">
            <span className="font-medium">Steps after the change</span>
            {preview.map((p, i) => (
              <span key={i} className="text-muted-foreground">
                {i + 1}. {p}
              </span>
            ))}
          </section>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={busy || !tasks.some((t) => t.picked)}
            onClick={() => void save()}
          >
            {busy ? <Spinner /> : <SaveIcon />} Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
