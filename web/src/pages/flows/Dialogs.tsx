import { GitPullRequestIcon, PlayIcon, RouteIcon } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { itemRef } from "@/lib/utils";
import { post, useLoad } from "../../api";
import {
  ModelSelect,
  rememberModel,
  useCodingModelChoice,
} from "../../components/ModelSelect";
import { Flow, PrMode, StoryForFlow, Templates } from "./shared";
import { FlowTaskList, PrModeChoice, TaskRow, isProcessTask, pickedFirst, previewSteps } from "./Tasks";

/** Takes over a GitHub pull request opened outside Orrery until it is ready to merge. */
export function WatchPrDialog({
  open,
  onClose,
  navigate,
}: {
  open: boolean;
  onClose: () => void;
  navigate: (p: string) => void;
}) {
  const [url, setUrl] = useState("");
  const [autopilot, setAutopilot] = useState(true);
  const [autoMerge, setAutoMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const model = useCodingModelChoice();
  const valid = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i.test(
    url.trim(),
  );
  const start = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const m = model.model || undefined;
      if (m) {
        rememberModel("implement", m);
      }
      const f = await post<Flow>("/api/flows/pull-request", {
        url: url.trim(),
        autopilot,
        autoMerge,
        model: m,
      });
      setUrl("");
      onClose();
      navigate(`/flows/${f.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitPullRequestIcon className="size-5 text-primary" /> Watch a pull
            request
          </DialogTitle>
          <DialogDescription>
            For a pull request opened outside Orrery. The flow waits for the
            checks and pipelines and the Copilot review; the auto-pilot fixes
            failing checks, conflicts, review comments (Copilot and team
            members) and conversation comments, pushes and replies, again and
            again until the pull request is ready to merge. No work item is
            changed.
          </DialogDescription>
        </DialogHeader>
        <Input
          placeholder="https://github.com/owner/repo/pull/123"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-label="Pull request URL"
          autoFocus
        />
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          Model for the auto-pilot
          <ModelSelect choice={model} />
        </label>
        <div className="flex flex-col gap-2 text-sm">
          <label className="flex items-center gap-2">
            <Switch checked={autopilot} onCheckedChange={setAutopilot} />{" "}
            Auto-pilot: fix checks and comments, push, reply
          </label>
          <label className="flex items-center gap-2">
            <Switch checked={autoMerge} onCheckedChange={setAutoMerge} />{" "}
            Auto-merge once ready (otherwise you click Merge)
          </label>
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !valid} onClick={() => void start()}>
            {busy ? <Spinner /> : <PlayIcon />} Start watching
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Starts a flow for a story: template, tasks in order with their repository, model, auto-pilot and auto-merge. */
export function StartFlowDialog({
  story,
  area,
  repos,
  defaultRepo,
  onClose,
  navigate,
}: {
  story?: StoryForFlow;
  area: string;
  repos: string[];
  defaultRepo: string;
  onClose: () => void;
  navigate: (p: string) => void;
}) {
  const templates = useLoad<Templates>(
    story ? "/api/flows/templates" : undefined,
  );
  const [templateId, setTemplateId] = useState("standard");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [prMode, setPrMode] = useState<PrMode>("per-task");
  const [autopilot, setAutopilot] = useState(true);
  const [autoMerge, setAutoMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const model = useCodingModelChoice();
  useEffect(() => {
    if (story) {
      setTasks(
        pickedFirst(
          story.tasks.map((t) => ({
            ...t,
            repo: defaultRepo,
            picked: !t.done && !isProcessTask(t.title),
          })),
        ),
      );
      setError(undefined);
    }
  }, [story, defaultRepo]);
  const template = templates.data?.templates.find((t) => t.id === templateId);
  const picked = tasks.filter((t) => t.picked);
  const preview = useMemo(
    () =>
      template && templates.data
        ? previewSteps(template.steps, tasks, prMode, templates.data.kinds)
        : [],
    [template, templates.data, tasks, prMode],
  );
  const start = async (): Promise<void> => {
    if (!story) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const m = model.model || undefined;
      if (m) {
        rememberModel("implement", m);
      }
      const f = await post<Flow>("/api/flows", {
        area,
        story: { id: story.id, title: story.title, url: story.url },
        tasks: picked.map(({ id, title, repo }) => ({ id, title, repo })),
        templateId,
        model: m,
        autopilot,
        autoMerge,
        prMode,
      });
      onClose();
      navigate(`/flows/${f.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!story} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RouteIcon className="size-5 text-primary" /> Start a flow
          </DialogTitle>
          <DialogDescription>
            {story && itemRef(story)} {story?.title}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            Template
            <NativeSelect
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
            >
              {templates.data?.templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            Model for the agents
            <ModelSelect choice={model} />
          </label>
        </div>
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Tasks, in the order they run</h3>
          <p className="text-xs text-muted-foreground">
            Drag a task by its handle to change the order. Unchecked tasks move
            to the end. When the flow starts a task, it sets it to Active and
            assigns it to you. Process tasks (Technical test, Deploy to stg...)
            are never coded: the template's test and deploy steps cover them, so
            they start unchecked. Checked, one whose step is not in the template
            gets that test or deploy step.
          </p>
          {tasks.length === 0 && (
            <p className="text-sm text-muted-foreground">
              This story has no tasks. Use Subtask first.
            </p>
          )}
          <FlowTaskList tasks={tasks} onChange={setTasks} repos={repos} />
        </section>
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Pull requests</h3>
          <PrModeChoice
            value={prMode}
            onChange={setPrMode}
            storyId={story?.id}
          />
        </section>
        <div className="flex flex-wrap gap-6 text-sm">
          <label className="flex items-center gap-2">
            <Switch checked={autopilot} onCheckedChange={setAutopilot} />{" "}
            Auto-pilot: fix PR review comments, push, reply
          </label>
          <label className="flex items-center gap-2">
            <Switch checked={autoMerge} onCheckedChange={setAutoMerge} />{" "}
            Auto-merge when approved and green
          </label>
        </div>
        {preview.length > 0 && (
          <section className="flex flex-col gap-1 rounded-md border bg-muted/30 p-3 text-xs">
            <span className="font-medium">Steps</span>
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
            disabled={
              busy ||
              !template ||
              (template.steps.some((s) => s.scope === "each-task") &&
                !picked.length)
            }
            onClick={() => void start()}
          >
            {busy ? <Spinner /> : <PlayIcon />} Start flow
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
