import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleXIcon,
  ClockIcon,
  CopyPlusIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  GripVerticalIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  RouteIcon,
  SaveIcon,
  SkipForwardIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  type CSSProperties,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn, itemRef } from "@/lib/utils";
import { api, del, post, put, timeAgo, useEvents, useLoad } from "../api";
import {
  ModelSelect,
  rememberModel,
  useCodingModelChoice,
} from "../components/ModelSelect";
import { StepPeek } from "../components/StepPeek";
import type { SettingsView } from "../types";

const DONE_STATES = /^(done|closed|removed|completed|resolved)$/i;

type StepKind =
  | "implement"
  | "pr-review"
  | "merge"
  | "open-pr"
  | "test-local"
  | "wait-dev"
  | "technical-test"
  | "deploy-stg"
  | "deploy-prd"
  | "approval";
type StepScope = "each-task" | "once";
type StepStatus =
  | "pending"
  | "running"
  | "waiting"
  | "attention"
  | "done"
  | "skipped"
  | "failed";
type PrMode = "per-task" | "single";

interface TemplateStep {
  kind: StepKind;
  scope: StepScope;
}

interface FlowTemplate {
  id: string;
  name: string;
  steps: TemplateStep[];
  builtIn?: boolean;
}

interface KindInfo {
  label: string;
  scopes: StepScope[];
  description: string;
}

interface Templates {
  templates: FlowTemplate[];
  kinds: Record<StepKind, KindInfo>;
}

interface FlowStep {
  id: string;
  kind: StepKind;
  title: string;
  taskId?: number;
  status: StepStatus;
  detail?: string;
  error?: string;
  prUrl?: string;
  deploymentIds?: string[];
  startedAt?: number;
  endedAt?: number;
  state?: {
    queued?: boolean;
    fix?: number;
    findings?: TestFinding[];
    pageUrl?: string;
  };
  progress?: StepProgress;
  runs: {
    id: string;
    kind: string;
    status: string;
    title: string;
    progress?: string;
  }[];
}

interface TestFinding {
  id: string;
  title: string;
  severity: "blocker" | "major" | "minor";
  expected?: string;
  actual?: string;
  evidence?: string;
}

/** Fix cycles a technical test can start (MAX_TEST_FIX_CYCLES on the server). */
const MAX_TEST_FIX_CYCLES = 2;

interface StepProgress {
  summary?: string;
  items: {
    label: string;
    state: "running" | "queued" | "success" | "failure" | "neutral";
    detail?: string;
    url?: string;
  }[];
  at: number;
}

const PROGRESS_DOT: Record<StepProgress["items"][number]["state"], string> = {
  running: "bg-sky-500 animate-pulse",
  queued: "bg-amber-500",
  failure: "bg-rose-500",
  success: "bg-emerald-500",
  neutral: "bg-muted-foreground",
};

/** One line for the step card: the merge queue or checks summary, else the first thing it waits on. */
function progressLine(p?: StepProgress): string | undefined {
  const first = p?.items[0];
  return (
    p?.summary ??
    (first
      ? `${first.label}${first.detail ? `: ${first.detail}` : ""}`
      : undefined)
  );
}

function ProgressList({ progress }: { progress: StepProgress }) {
  return (
    <div className="flex flex-col gap-1" data-slot="step-progress">
      {progress.summary && (
        <span className="text-xs font-medium">{progress.summary}</span>
      )}
      {progress.items.map((it, i) => (
        <div key={i} className="flex min-w-0 items-center gap-2 text-xs">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              PROGRESS_DOT[it.state],
            )}
          />
          {it.url ? (
            <a
              href={it.url}
              target="_blank"
              rel="noreferrer"
              className="truncate font-medium hover:underline"
              title={it.label}
            >
              {it.label}
            </a>
          ) : (
            <span className="truncate font-medium" title={it.label}>
              {it.label}
            </span>
          )}
          <span className="truncate text-muted-foreground" title={it.detail}>
            {it.detail ?? it.state}
          </span>
        </div>
      ))}
      <span className="text-[10px] text-muted-foreground">
        Updated {timeAgo(progress.at)}
      </span>
    </div>
  );
}

/** A merge step whose pull request is in GitHub's merge queue: only GitHub acts on it now. */
const inMergeQueue = (s: FlowStep): boolean =>
  s.kind === "merge" && s.status === "waiting" && !!s.state?.queued;
const stepLabel = (s: FlowStep): string =>
  inMergeQueue(s) ? "Queued to merge" : STEP_STYLE[s.status].label;

export interface Flow {
  id: string;
  createdAt: number;
  updatedAt: number;
  name: string;
  status: "running" | "paused" | "attention" | "done" | "stopped" | "failed";
  area: string;
  story: { id: number; title: string; url?: string };
  tasks: { id: number; title: string; repo: string }[];
  workItemUrls?: Record<number, string>;
  prMode?: PrMode;
  template?: TemplateStep[];
  model?: string;
  autopilot: boolean;
  autoMerge: boolean;
  fixes?: {
    cycle: number;
    taskId: number;
    repo: string;
    findings: TestFinding[];
    pageUrl?: string;
  }[];
  /** Pull request opened outside Orrery that the flow watches (no work item). */
  pr?: { url: string; title: string; repo: { name: string; url: string } };
  steps: FlowStep[];
  events: { at: number; text: string; level?: string }[];
}

export interface StoryForFlow {
  id: number;
  key?: string;
  title: string;
  url?: string;
  tasks: { id: number; title: string; done: boolean }[];
}

/** Story tasks that track the process; they are never coded (as in the server's types.ts). */
const PROCESS_TASK =
  /^(tasking|non[- ]functional requirements|technical test|fa test|done|deploy to (dev|stg|staging|prd|prod|production))$/i;
const PROCESS_STEPS: [RegExp, StepKind][] = [
  [/^(fa\/)?technical tests?( \(dev\))?$/i, "technical-test"],
  [/^deploy (to )?dev$/i, "wait-dev"],
  [/^deploy (to )?(stg|staging)$/i, "deploy-stg"],
  [/^deploy (to )?(prd|prod|production)$/i, "deploy-prd"],
];
const PROCESS_ORDER: StepKind[] = [
  "wait-dev",
  "technical-test",
  "deploy-stg",
  "deploy-prd",
];
const isProcessTask = (title: string): boolean =>
  PROCESS_TASK.test(title.trim()) ||
  PROCESS_STEPS.some(([re]) => re.test(title.trim()));
const processStepOf = (title: string): StepKind | undefined =>
  PROCESS_STEPS.find(([re]) => re.test(title.trim()))?.[1];

interface TaskRow {
  id: number;
  title: string;
  repo: string;
  picked: boolean;
  done: boolean;
  /** Editing a flow: the task already has steps that started. */
  started?: boolean;
}

/** Steps of a template for the picked tasks, as in the server's expandTemplate. */
function previewSteps(
  template: TemplateStep[],
  tasks: TaskRow[],
  prMode: PrMode,
  kinds: Record<StepKind, KindInfo>,
): string[] {
  let steps = template;
  const at = steps.findIndex(
    (s) => s.kind === "implement" && s.scope === "each-task",
  );
  if (prMode === "single" && at >= 0) {
    let start = at;
    while (start > 0 && steps[start - 1].scope === "each-task") {
      start--;
    }
    let end = at;
    while (end < steps.length && steps[end].scope === "each-task") {
      end++;
    }
    const block = steps.slice(start, end);
    const isPr = (s: TemplateStep): boolean =>
      s.kind === "pr-review" || s.kind === "merge";
    const firstPr = block.findIndex(isPr);
    const coding = firstPr < 0 ? block : block.slice(0, firstPr);
    const review = firstPr < 0 ? [] : block.slice(firstPr);
    steps = [
      ...steps.slice(0, start),
      ...coding,
      { kind: "open-pr", scope: "once" },
      ...review.map((s) => ({ kind: s.kind, scope: "once" as const })),
      ...steps.slice(end),
    ];
  }
  const out: string[] = [];
  const storyKinds = new Set(
    steps.filter((s) => s.scope === "once").map((s) => s.kind),
  );
  const picked = tasks.filter((x) => x.picked);
  const processSteps = picked
    .map((t) => ({ t, kind: processStepOf(t.title) }))
    .filter(
      (x): x is { t: TaskRow; kind: StepKind } =>
        !!x.kind && !storyKinds.has(x.kind),
    )
    .sort(
      (a, b) => PROCESS_ORDER.indexOf(a.kind) - PROCESS_ORDER.indexOf(b.kind),
    );
  const flushBefore = (kind: StepKind): void => {
    while (
      processSteps.length &&
      PROCESS_ORDER.indexOf(processSteps[0].kind) < PROCESS_ORDER.indexOf(kind)
    ) {
      const p = processSteps.shift()!;
      out.push(`#${p.t.id}: ${kinds[p.kind].label}`);
    }
  };
  for (let i = 0; i < steps.length; ) {
    if (steps[i].scope === "once") {
      if (PROCESS_ORDER.includes(steps[i].kind)) {
        flushBefore(steps[i].kind);
      }
      out.push(kinds[steps[i++].kind].label);
      continue;
    }
    const block: TemplateStep[] = [];
    while (i < steps.length && steps[i].scope === "each-task") {
      block.push(steps[i++]);
    }
    for (const t of picked.filter((x) => !isProcessTask(x.title))) {
      out.push(
        `#${t.id}: ${block.map((b) => kinds[b.kind].label).join(" > ")}`,
      );
    }
  }
  out.push(...processSteps.map((p) => `#${p.t.id}: ${kinds[p.kind].label}`));
  return out;
}

/** Pull request per task, or one pull request for the story with the tasks coded on one branch. */
function PrModeChoice({
  value,
  onChange,
  storyId,
}: {
  value: PrMode;
  onChange: (v: PrMode) => void;
  storyId?: number;
}) {
  const options: { mode: PrMode; title: string; hint: string }[] = [
    {
      mode: "per-task",
      title: "A pull request per task",
      hint: "Each task is reviewed and merged before the next one starts.",
    },
    {
      mode: "single",
      title: "One pull request for the story",
      hint: `Faster: tasks are coded one after the other on branch #${storyId ?? "<story>"}, then one pull request is reviewed and merged.`,
    },
  ];
  return (
    <div
      className="grid gap-2 sm:grid-cols-2"
      role="radiogroup"
      aria-label="Pull requests"
    >
      {options.map((o) => (
        <button
          key={o.mode}
          type="button"
          role="radio"
          data-slot="pr-mode"
          aria-checked={value === o.mode}
          onClick={() => onChange(o.mode)}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 rounded-md border px-3 py-2 text-left hover:bg-muted/50",
            value === o.mode && "border-primary bg-primary/10",
          )}
        >
          <span className="text-sm font-medium">{o.title}</span>
          <span className="text-xs text-muted-foreground">{o.hint}</span>
        </button>
      ))}
    </div>
  );
}

/** Included tasks first, in their order; excluded ones after them. */
function pickedFirst<T extends { picked: boolean }>(list: T[]): T[] {
  return [...list.filter((t) => t.picked), ...list.filter((t) => !t.picked)];
}

/** Tasks of a flow, in the order they run: drag handle (or arrow keys), include checkbox, repository. */
function FlowTaskList({
  tasks,
  onChange,
  repos,
}: {
  tasks: TaskRow[];
  onChange: (tasks: TaskRow[]) => void;
  repos: string[];
}) {
  const [armed, setArmed] = useState<number>();
  const [dragging, setDragging] = useState<number>();
  const [over, setOver] = useState<number>();
  const move = (from: number, to: number): void => {
    if (from === to || to < 0 || to >= tasks.length) {
      return;
    }
    const next = [...tasks];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    onChange(pickedFirst(next));
  };
  const toggle = (id: number, picked: boolean): void => {
    const item = { ...tasks.find((x) => x.id === id)!, picked };
    const rest = tasks.filter((x) => x.id !== id);
    const firstOut = rest.findIndex((x) => !x.picked);
    // Included again: after the last included task; excluded: last.
    const at = picked && firstOut >= 0 ? firstOut : rest.length;
    onChange([...rest.slice(0, at), item, ...rest.slice(at)]);
  };
  return (
    <>
      {tasks.map((t, i) => (
        <div
          key={t.id}
          draggable={armed === t.id}
          onDragStart={(e) => {
            setDragging(i);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", String(t.id));
          }}
          onDragOver={(e) => {
            if (dragging !== undefined) {
              e.preventDefault();
              setOver(i);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (dragging !== undefined) {
              move(dragging, i);
            }
            setDragging(undefined);
            setOver(undefined);
          }}
          onDragEnd={() => {
            setDragging(undefined);
            setOver(undefined);
            setArmed(undefined);
          }}
          className={cn(
            "flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm transition-colors",
            !t.picked && "opacity-60",
            dragging === i && "opacity-40",
            over === i &&
              dragging !== undefined &&
              dragging !== i &&
              (dragging < i
                ? "border-b-2 border-b-primary"
                : "border-t-2 border-t-primary"),
          )}
        >
          <button
            type="button"
            data-slot="drag-handle"
            className="flex h-7 w-5 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground active:cursor-grabbing"
            aria-label={`Drag to reorder #${t.id} (or use the arrow keys)`}
            title="Drag to reorder"
            onPointerDown={() => setArmed(t.id)}
            onPointerUp={() => setArmed(undefined)}
            onKeyDown={(e) => {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                move(i, i + (e.key === "ArrowUp" ? -1 : 1));
              }
            }}
          >
            <GripVerticalIcon className="size-4" />
          </button>
          <Checkbox
            checked={t.picked}
            onCheckedChange={(v) => toggle(t.id, v === true)}
            aria-label={`Include #${t.id}`}
          />
          <span className="font-mono text-xs text-muted-foreground">
            {t.id}
          </span>
          <span className="min-w-0 flex-1 truncate" title={t.title}>
            {t.title}
          </span>
          {t.started && <Badge variant="info">started</Badge>}
          {isProcessTask(t.title) && (
            <Badge
              variant="outline"
              title="Not coded: a test or deploy step covers it"
            >
              {processStepOf(t.title) ? "test / deploy step" : "not coded"}
            </Badge>
          )}
          {t.done && <Badge variant="outline">done</Badge>}
          {t.picked ? (
            <Badge variant="secondary" className="tabular-nums">
              #{i + 1}
            </Badge>
          ) : (
            <Badge variant="outline">not in flow</Badge>
          )}
          <NativeSelect
            size="sm"
            className="w-48"
            value={t.repo}
            disabled={t.started}
            onChange={(e) =>
              onChange(
                tasks.map((x) =>
                  x.id === t.id ? { ...x, repo: e.target.value } : x,
                ),
              )
            }
            aria-label="Repository"
          >
            {[...new Set([t.repo, ...repos])].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </NativeSelect>
        </div>
      ))}
    </>
  );
}

const FLOW_STATUS: Record<
  Flow["status"],
  {
    label: string;
    variant: "info" | "warning" | "success" | "destructive" | "secondary";
  }
> = {
  running: { label: "Running", variant: "info" },
  paused: { label: "Paused", variant: "secondary" },
  attention: { label: "Needs you", variant: "warning" },
  done: { label: "Done", variant: "success" },
  stopped: { label: "Stopped", variant: "secondary" },
  failed: { label: "Failed", variant: "destructive" },
};

const STEP_STYLE: Record<StepStatus, { ring: string; label: string }> = {
  pending: {
    ring: "border-border text-muted-foreground",
    label: "Not started",
  },
  running: {
    ring: "border-sky-500 text-sky-500 bg-sky-500/10",
    label: "Running",
  },
  waiting: {
    ring: "border-amber-500 text-amber-500 bg-amber-500/10",
    label: "Waiting",
  },
  attention: {
    ring: "border-rose-500 text-rose-500 bg-rose-500/10",
    label: "Needs you",
  },
  done: {
    ring: "border-emerald-500 text-emerald-500 bg-emerald-500/10",
    label: "Done",
  },
  skipped: {
    ring: "border-dashed border-border text-muted-foreground",
    label: "Skipped",
  },
  failed: {
    ring: "border-rose-500 text-rose-500 bg-rose-500/10",
    label: "Failed",
  },
};

function StepIcon({
  status,
  className,
}: {
  status: StepStatus;
  className?: string;
}) {
  const c = cn("size-4", className);
  switch (status) {
    case "running":
      return <Spinner className={c} />;
    case "waiting":
      return <ClockIcon className={c} />;
    case "attention":
      return <TriangleAlertIcon className={c} />;
    case "done":
      return <CheckCircle2Icon className={c} />;
    case "skipped":
      return <SkipForwardIcon className={c} />;
    case "failed":
      return <CircleXIcon className={c} />;
    default:
      return <CircleDashedIcon className={c} />;
  }
}

/** Consecutive steps of the same task (or the story) form one stage of the pipeline. */
function stages(
  flow: Flow,
): { key: string; label: string; url?: string; steps: FlowStep[] }[] {
  const out: { key: string; label: string; url?: string; steps: FlowStep[] }[] =
    [];
  for (const s of flow.steps) {
    const last = out[out.length - 1];
    if (last && last.steps[0].taskId === s.taskId) {
      last.steps.push(s);
      continue;
    }
    const task = flow.tasks.find((t) => t.id === s.taskId);
    const fix = flow.fixes?.find((x) => x.taskId === s.taskId);
    if (flow.pr) {
      out.push({
        key: `${s.id}`,
        label: `Pull request ${flow.pr.url.replace(/^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+).*$/, "$1#$2")}`,
        url: flow.pr.url,
        steps: [s],
      });
      continue;
    }
    const label = task
      ? `#${task.id} ${task.title}`
      : fix
        ? `Fix ${fix.cycle}: #${fix.taskId}`
        : s.taskId === flow.story.id || s.taskId === undefined
          ? `Story #${flow.story.id}`
          : `#${s.taskId}`;
    out.push({
      key: `${s.id}`,
      label,
      url: s.taskId !== undefined ? flow.workItemUrls?.[s.taskId] : undefined,
      steps: [s],
    });
  }
  return out;
}

/** Width of the step preview (w-[26rem]) and the room it needs below a step before it opens above it instead. */
const PEEK_WIDTH = 416;
const PEEK_ROOM = 360;

function Pipeline({
  flow,
  selected,
  onSelect,
}: {
  flow: Flow;
  selected?: string;
  onSelect: (id: string) => void;
}) {
  const list = stages(flow);
  const [peek, setPeek] = useState<{ id: string; style: CSSProperties }>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A clicked step shows its details instead: no preview until the pointer leaves it.
  const muted = useRef<string>(undefined);
  // Opens after a short pause so moving across the pipeline does not flash previews.
  const openPeek = (id: string, el: HTMLElement): void => {
    clearTimeout(timer.current);
    if (muted.current === id) {
      return;
    }
    timer.current = setTimeout(() => {
      const r = el.getBoundingClientRect();
      const left = Math.max(
        8,
        Math.min(r.left, window.innerWidth - PEEK_WIDTH - 8),
      );
      setPeek({
        id,
        style:
          r.bottom + PEEK_ROOM > window.innerHeight
            ? { bottom: window.innerHeight - r.top + 8, left }
            : { top: r.bottom + 8, left },
      });
    }, 300);
  };
  const closePeek = (): void => {
    clearTimeout(timer.current);
    setPeek(undefined);
  };
  useEffect(() => {
    if (!peek) {
      return;
    }
    // The preview is placed with fixed coordinates: hide it when the page moves.
    const hide = (): void => setPeek(undefined);
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [peek]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const peeked = flow.steps.find((s) => s.id === peek?.id);
  return (
    <div className="flex flex-wrap items-stretch gap-2">
      {list.map((stage, i) => {
        const stageStatus: StepStatus = stage.steps.some(
          (s) => s.status === "attention" || s.status === "failed",
        )
          ? "attention"
          : stage.steps.some(
                (s) => s.status === "running" || s.status === "waiting",
              )
            ? "running"
            : stage.steps.every(
                  (s) => s.status === "done" || s.status === "skipped",
                )
              ? "done"
              : "pending";
        return (
          <div key={stage.key} className="flex items-center gap-2">
            <div
              className={cn(
                "flex flex-col gap-2 rounded-lg border p-2.5",
                stageStatus === "attention" && "border-rose-500/60",
                stageStatus === "running" && "border-sky-500/60",
                stageStatus === "done" && "border-emerald-500/40",
              )}
            >
              {stage.url ? (
                <a
                  href={stage.url}
                  target="_blank"
                  rel="noreferrer"
                  data-slot="stage-workitem"
                  className="flex max-w-72 items-center gap-1 px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  title={`Open ${stage.label}`}
                >
                  <span className="truncate">{stage.label}</span>
                  <ExternalLinkIcon className="size-3 shrink-0" />
                </a>
              ) : (
                <div
                  className="max-w-72 truncate px-1 text-xs font-medium text-muted-foreground"
                  title={stage.label}
                >
                  {stage.label}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                {stage.steps.map((s, j) => (
                  <div key={s.id} className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-slot="flow-step"
                      onClick={() => {
                        closePeek();
                        muted.current = s.id;
                        onSelect(s.id);
                      }}
                      onMouseEnter={(e) => openPeek(s.id, e.currentTarget)}
                      onMouseLeave={() => {
                        muted.current = undefined;
                        closePeek();
                      }}
                      onFocus={(e) =>
                        e.currentTarget.matches(":focus-visible") &&
                        openPeek(s.id, e.currentTarget)
                      }
                      onBlur={closePeek}
                      aria-label={`${s.title}: ${stepLabel(s)}`}
                      className={cn(
                        "flex w-28 cursor-pointer flex-col items-center gap-1 rounded-md border-2 px-2 py-2 text-center transition-colors hover:bg-muted/60",
                        STEP_STYLE[s.status].ring,
                        selected === s.id &&
                          "ring-2 ring-primary ring-offset-2 ring-offset-background",
                      )}
                    >
                      <StepIcon status={s.status} />
                      <span
                        className={cn(
                          "text-xs font-medium leading-tight text-foreground",
                          s.status === "skipped" &&
                            "line-through text-muted-foreground",
                        )}
                      >
                        {s.title.replace(/ #\d+$/, "")}
                      </span>
                      <span className="text-[10px] leading-tight">
                        {stepLabel(s)}
                      </span>
                      {(s.status === "waiting" || s.status === "running") &&
                        progressLine(s.progress) && (
                          <span
                            className="line-clamp-2 text-[10px] leading-tight text-muted-foreground"
                            data-slot="step-progress-line"
                            title={progressLine(s.progress)}
                          >
                            {progressLine(s.progress)}
                          </span>
                        )}
                    </button>
                    {j < stage.steps.length - 1 && (
                      <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </div>
                ))}
              </div>
            </div>
            {i < list.length - 1 && (
              <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
            )}
          </div>
        );
      })}
      {peeked && peek && (
        <StepPeek
          key={peeked.id}
          runId={peeked.runs[peeked.runs.length - 1]?.id}
          title={peeked.title}
          status={stepLabel(peeked)}
          detail={peeked.detail}
          error={peeked.error}
          style={peek.style}
        />
      )}
    </div>
  );
}

function StepPanel({
  flow,
  step,
  onChanged,
  navigate,
}: {
  flow: Flow;
  step: FlowStep;
  onChanged: (f: Flow) => void;
  navigate: (p: string) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [prUrl, setPrUrl] = useState("");
  const act = async (action: string, value?: string): Promise<void> => {
    setBusy(action);
    setError(undefined);
    try {
      onChanged(
        await post<Flow>(
          `/api/flows/${flow.id}/steps/${step.id}/${action}`,
          value !== undefined ? { value } : {},
        ),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const active =
    step.status === "running" ||
    step.status === "waiting" ||
    step.status === "attention" ||
    step.status === "failed";
  const prStep =
    step.kind === "implement" ||
    step.kind === "pr-review" ||
    step.kind === "merge";
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <span
            className={cn(
              "flex size-7 items-center justify-center rounded-full border-2",
              STEP_STYLE[step.status].ring,
            )}
          >
            <StepIcon status={step.status} className="size-3.5" />
          </span>
          {step.title}
          <Badge variant="outline">{stepLabel(step)}</Badge>
          {(() => {
            const working = [...step.runs]
              .reverse()
              .find(
                (r) =>
                  !["done", "failed", "stopped", "idle", "unknown"].includes(
                    r.status,
                  ),
              );
            return (
              working && (
                <Button
                  size="sm"
                  className="ml-auto"
                  data-slot="watch-live"
                  onClick={() => navigate(`/runs/${working.id}`)}
                >
                  <EyeIcon /> Watch the agent live
                </Button>
              )
            );
          })()}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {step.detail && <p>{step.detail}</p>}
        {step.progress &&
          (step.status === "waiting" || step.status === "running") && (
            <ProgressList progress={step.progress} />
          )}
        {step.error && (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription>{step.error}</AlertDescription>
          </Alert>
        )}
        {step.kind === "technical-test" &&
          step.status === "attention" &&
          !!step.state?.findings?.length && (
            <FindingsDecision
              key={step.id}
              flow={flow}
              step={step}
              findings={step.state.findings}
              onChanged={onChanged}
            />
          )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {step.startedAt && <span>Started {timeAgo(step.startedAt)}</span>}
          {step.taskId !== undefined && flow.workItemUrls?.[step.taskId] && (
            <a
              href={flow.workItemUrls[step.taskId]}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1"
            >
              {step.taskId === flow.story.id ? "Story" : "Task"} #{step.taskId}{" "}
              <ExternalLinkIcon className="size-3" />
            </a>
          )}
          {step.endedAt && <span>Ended {timeAgo(step.endedAt)}</span>}
          {step.prUrl && (
            <a
              href={step.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1"
            >
              Pull request <ExternalLinkIcon className="size-3" />
            </a>
          )}
          {step.deploymentIds?.map((id) => (
            <Button
              key={id}
              variant="link"
              size="xs"
              className="h-auto p-0 text-xs"
              onClick={() => navigate(`/deployments/${id}`)}
            >
              Deployment
            </Button>
          ))}
        </div>
        {step.runs.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              Agent runs
            </span>
            {step.runs.map((r) => (
              <button
                key={r.id}
                type="button"
                data-slot="flow-run"
                className="flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted/50"
                onClick={() => navigate(`/runs/${r.id}`)}
              >
                <Badge variant="secondary">{r.kind}</Badge>
                <span className="min-w-0 flex-1 truncate">{r.title}</span>
                <span className="text-muted-foreground">
                  {r.progress ?? r.status}
                </span>
                <ExternalLinkIcon className="size-3" />
              </button>
            ))}
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          {step.kind === "merge" &&
            step.prUrl &&
            step.status === "waiting" &&
            !inMergeQueue(step) && (
              <Button
                size="sm"
                disabled={!!busy}
                onClick={() =>
                  confirm("Merge this pull request now?") && void act("merge")
                }
              >
                {busy === "merge" ? <Spinner /> : <GitMergeIcon />} Merge
              </Button>
            )}
          {(step.status === "waiting" ||
            step.status === "attention" ||
            step.status === "failed") &&
            !inMergeQueue(step) && (
              <Button
                size="sm"
                variant={step.kind === "approval" ? "default" : "outline"}
                disabled={!!busy}
                onClick={() => void act("continue")}
              >
                <CheckCircle2Icon />{" "}
                {step.kind === "approval" ? "Continue" : "Mark done"}
              </Button>
            )}
          {(step.status === "attention" ||
            step.status === "failed" ||
            step.status === "done" ||
            step.status === "skipped") && (
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() =>
                confirm(`Run "${step.title}" again?`) && void act("retry")
              }
            >
              <RotateCcwIcon /> Retry
            </Button>
          )}
          {step.status !== "done" && step.status !== "skipped" && (
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() =>
                confirm(
                  `Skip "${step.title}"?${active ? " Its running agent is stopped." : ""}`,
                ) && void act("skip")
              }
            >
              <SkipForwardIcon /> Skip
            </Button>
          )}
          {step.status === "pending" && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() =>
                confirm(`Remove "${step.title}" from the flow?`) &&
                void act("remove")
              }
            >
              <Trash2Icon /> Remove
            </Button>
          )}
        </div>
        {prStep &&
          !flow.pr &&
          step.status !== "done" &&
          step.status !== "skipped" && (
            <div className="flex gap-2">
              <Input
                className="h-8"
                placeholder="Pull request URL (to use an existing PR)"
                value={prUrl}
                onChange={(e) => setPrUrl(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!prUrl.trim() || !!busy}
                onClick={() =>
                  void act("set-pr", prUrl.trim()).then(() => setPrUrl(""))
                }
              >
                Set PR
              </Button>
            </div>
          )}
      </CardContent>
    </Card>
  );
}

/** Per finding of a technical test: fix it in a fix cycle, or accept it with a reason. */
function FindingsDecision({
  flow,
  step,
  findings,
  onChanged,
}: {
  flow: Flow;
  step: FlowStep;
  findings: TestFinding[];
  onChanged: (f: Flow) => void;
}) {
  const canFix = (flow.fixes?.length ?? 0) < MAX_TEST_FIX_CYCLES;
  const repos = [
    ...new Set([
      ...flow.tasks.map((t) => t.repo),
      ...(flow.fixes ?? []).map((x) => x.repo),
    ]),
  ];
  const [choice, setChoice] = useState<
    Record<string, { action: "fix" | "accept"; reason: string }>
  >(() =>
    Object.fromEntries(
      findings.map((f) => [
        f.id,
        { action: canFix ? "fix" : "accept", reason: "" },
      ]),
    ),
  );
  const [repo, setRepo] = useState(repos[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toFix = findings.filter((f) => choice[f.id]?.action === "fix").length;
  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const decisions = findings.map((f) => ({ id: f.id, ...choice[f.id] }));
      onChanged(
        await post<Flow>(`/api/flows/${flow.id}/steps/${step.id}/findings`, {
          decisions,
          repo: toFix ? repo : undefined,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const set = (
    id: string,
    patch: Partial<{ action: "fix" | "accept"; reason: string }>,
  ): void => setChoice((c) => ({ ...c, [id]: { ...c[id], ...patch } }));
  return (
    <div
      className="flex flex-col gap-2 rounded-lg border p-3"
      data-slot="test-findings"
    >
      <span className="text-xs font-medium text-muted-foreground">
        Test findings
        {step.state?.pageUrl && (
          <>
            {" "}
            (
            <a
              href={step.state.pageUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:underline"
            >
              test page
            </a>
            )
          </>
        )}
        : fix them in a new task (code, PR, merge, dev, re-test) or accept them
        with a reason recorded on the story.
      </span>
      {findings.map((f) => (
        <div
          key={f.id}
          className="flex flex-col gap-1.5 rounded-md border bg-muted/30 p-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={f.severity === "blocker" ? "destructive" : "secondary"}
            >
              {f.severity}
            </Badge>
            <span className="font-medium">{f.id}</span>
            <span className="min-w-0 flex-1">{f.title}</span>
            <NativeSelect
              className="h-8 w-32"
              value={choice[f.id]?.action}
              onChange={(e) =>
                set(f.id, { action: e.target.value as "fix" | "accept" })
              }
            >
              <option value="fix" disabled={!canFix}>
                Fix
              </option>
              <option value="accept">Accept</option>
            </NativeSelect>
          </div>
          {(f.expected || f.actual) && (
            <div className="text-xs text-muted-foreground">
              {f.expected && <div>Expected: {f.expected}</div>}
              {f.actual && <div>Actual: {f.actual}</div>}
            </div>
          )}
          {f.evidence &&
            (/^https:\/\//i.test(f.evidence) ? (
              <a
                href={f.evidence}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                Evidence <ExternalLinkIcon className="size-3" />
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                Evidence: {f.evidence}
              </span>
            ))}
          {choice[f.id]?.action === "accept" && (
            <Input
              className="h-8"
              placeholder="Why is it accepted without a fix?"
              value={choice[f.id].reason}
              onChange={(e) => set(f.id, { reason: e.target.value })}
            />
          )}
        </div>
      ))}
      {!canFix && (
        <p className="text-xs text-amber-600 dark:text-amber-300">
          The flow already ran {MAX_TEST_FIX_CYCLES} fix cycles: accept the
          remaining findings, or Skip.
        </p>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {toFix > 0 && repos.length > 1 && (
          <NativeSelect
            className="h-8 w-56"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
          >
            {repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </NativeSelect>
        )}
        <Button size="sm" disabled={busy} onClick={() => void submit()}>
          {busy ? <Spinner /> : <CheckCircle2Icon />}{" "}
          {toFix
            ? `Start fix cycle for ${toFix} finding(s)`
            : "Accept and continue"}
        </Button>
      </div>
    </div>
  );
}

/** Edits a flow, also while it runs: add, remove and reorder tasks, change the pull request mode. */
function EditFlowDialog({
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

function FlowDetail({
  flow,
  onChanged,
  navigate,
}: {
  flow: Flow;
  onChanged: (f: Flow) => void;
  navigate: (p: string) => void;
}) {
  const current = flow.steps.find(
    (s) => s.status !== "done" && s.status !== "skipped",
  );
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const step =
    flow.steps.find((s) => s.id === (selected ?? current?.id)) ??
    current ??
    flow.steps[flow.steps.length - 1];
  const done = flow.steps.filter(
    (s) => s.status === "done" || s.status === "skipped",
  ).length;
  const call = async (fn: () => Promise<Flow>): Promise<void> => {
    setError(undefined);
    try {
      onChanged(await fn());
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const live =
    flow.status === "running" ||
    flow.status === "attention" ||
    flow.status === "paused";
  const details = useRef<HTMLDivElement>(null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card className="gap-4">
        <CardHeader className="flex flex-row flex-wrap items-center gap-3">
          <CardTitle className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <RouteIcon className="size-5 text-primary" />
            <span className="truncate">{flow.name}</span>
            <Badge variant={FLOW_STATUS[flow.status].variant}>
              {FLOW_STATUS[flow.status].label}
            </Badge>
            <span className="text-xs font-normal text-muted-foreground">
              {done}/{flow.steps.length} steps
            </span>
          </CardTitle>
          {!flow.pr && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setEditing(true)}
            >
              <PencilIcon /> Edit
            </Button>
          )}
          {live && (
            <div className="flex gap-2">
              {flow.status === "paused" ? (
                <Button
                  size="sm"
                  onClick={() =>
                    void call(() => post<Flow>(`/api/flows/${flow.id}/resume`))
                  }
                >
                  <PlayIcon /> Resume
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void call(() => post<Flow>(`/api/flows/${flow.id}/pause`))
                  }
                >
                  <PauseIcon /> Pause
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  confirm("Stop this flow? Running agents are stopped.") &&
                  void call(() => post<Flow>(`/api/flows/${flow.id}/stop`))
                }
              >
                <SquareIcon /> Stop
              </Button>
            </div>
          )}
          {(flow.status === "stopped" || flow.status === "done") && (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void call(() => post<Flow>(`/api/flows/${flow.id}/resume`))
                }
              >
                <PlayIcon /> Resume
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  confirm(
                    "Delete this flow? Its runs, pull requests and deployments stay.",
                  ) &&
                  void del(`/api/flows/${flow.id}`)
                    .then(() => navigate("/flows"))
                    .catch((e: Error) => setError(e.message))
                }
              >
                <Trash2Icon /> Delete
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <label
              className="flex items-center gap-2"
              title="Fix the review comments, push, and reply to each comment automatically"
            >
              <Switch
                checked={flow.autopilot}
                onCheckedChange={(v) =>
                  void call(() =>
                    api<Flow>("PATCH", `/api/flows/${flow.id}`, {
                      autopilot: v,
                    }),
                  )
                }
              />{" "}
              Auto-pilot
            </label>
            <label
              className="flex items-center gap-2"
              title="Merge when approved, checks green and no unresolved thread"
            >
              <Switch
                checked={flow.autoMerge}
                onCheckedChange={(v) =>
                  void call(() =>
                    api<Flow>("PATCH", `/api/flows/${flow.id}`, {
                      autoMerge: v,
                    }),
                  )
                }
              />{" "}
              Auto-merge
            </label>
            {flow.model && (
              <span className="text-xs text-muted-foreground">
                Model: {flow.model}
              </span>
            )}
            {flow.pr ? (
              <a
                href={flow.pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                <GitPullRequestIcon className="size-3" /> Pull request opened
                outside Orrery ({flow.pr.repo.name}){" "}
                <ExternalLinkIcon className="size-3" />
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                {flow.prMode === "single"
                  ? `One pull request for the story (branch #${flow.story.id})`
                  : "A pull request per task"}
              </span>
            )}
            {!flow.pr && flow.story.url && (
              <a
                href={flow.story.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                Story #{flow.story.id} <ExternalLinkIcon className="size-3" />
              </a>
            )}
          </div>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Pipeline
            flow={flow}
            selected={step?.id}
            onSelect={(id) => {
              setSelected(id);
              // The details are below the pipeline, often out of view.
              requestAnimationFrame(() =>
                details.current?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                }),
              );
            }}
          />
        </CardContent>
      </Card>
      <div ref={details} className="scroll-mt-4">
        {step && (
          <StepPanel
            key={step.id}
            flow={flow}
            step={step}
            onChanged={onChanged}
            navigate={navigate}
          />
        )}
      </div>
      <EditFlowDialog
        flow={flow}
        open={editing}
        onClose={() => setEditing(false)}
        onSaved={onChanged}
      />
      <Card className="gap-2">
        <CardHeader>
          <CardTitle className="text-sm">Activity</CardTitle>
        </CardHeader>
        <CardContent className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          {[...flow.events].reverse().map((e, i) => (
            <div
              key={i}
              className={cn(
                "text-xs",
                e.level === "error"
                  ? "text-destructive"
                  : e.level === "warn"
                    ? "text-amber-600 dark:text-amber-300"
                    : "text-muted-foreground",
              )}
            >
              {new Date(e.at).toLocaleString()} {e.text}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function TemplateEditor({
  data,
  onSaved,
}: {
  data: Templates;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState<FlowTemplate>();
  const [error, setError] = useState<string>();
  const kinds = (Object.entries(data.kinds) as [StepKind, KindInfo][]).filter(
    ([, info]) => info.scopes.length > 0,
  );
  const save = async (): Promise<void> => {
    if (!editing) {
      return;
    }
    setError(undefined);
    try {
      await put("/api/flows/templates", {
        id: editing.builtIn ? undefined : editing.id,
        name: editing.name,
        steps: editing.steps,
      });
      setEditing(undefined);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const move = (i: number, d: number): void => {
    if (!editing) {
      return;
    }
    const steps = [...editing.steps];
    [steps[i], steps[i + d]] = [steps[i + d], steps[i]];
    setEditing({ ...editing, steps });
  };
  return (
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      <Card className="h-fit gap-0 overflow-hidden py-0">
        {data.templates.map((t) => (
          <div
            key={t.id}
            className="flex items-center gap-2 border-b px-4 py-3 text-sm last:border-b-0"
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              {t.name}
            </span>
            {t.builtIn && <Badge variant="outline">built-in</Badge>}
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7"
              title={t.builtIn ? "Duplicate" : "Edit"}
              onClick={() =>
                setEditing(
                  t.builtIn
                    ? { ...t, id: "", builtIn: false, name: `${t.name} (copy)` }
                    : t,
                )
              }
            >
              {t.builtIn ? <CopyPlusIcon /> : <SaveIcon />}
            </Button>
            {!t.builtIn && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7"
                title="Delete"
                onClick={() =>
                  confirm(`Delete template "${t.name}"?`) &&
                  void del(`/api/flows/templates/${t.id}`).then(onSaved)
                }
              >
                <Trash2Icon />
              </Button>
            )}
          </div>
        ))}
        <div className="p-3">
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            onClick={() =>
              setEditing({
                id: "",
                name: "My flow",
                steps: [{ kind: "implement", scope: "each-task" }],
              })
            }
          >
            <PlusIcon /> New template
          </Button>
        </div>
      </Card>
      {editing ? (
        <Card className="gap-3">
          <CardHeader>
            <CardTitle className="text-base">
              {editing.id ? "Edit template" : "New template"}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Input
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              aria-label="Template name"
            />
            <p className="text-xs text-muted-foreground">
              Consecutive &quot;each task&quot; steps repeat for every task, one
              task after the other; &quot;once&quot; steps run once for the
              story.
            </p>
            {editing.steps.map((s, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="w-5 text-right text-xs text-muted-foreground">
                  {i + 1}
                </span>
                <NativeSelect
                  size="sm"
                  className="w-56"
                  value={s.kind}
                  onChange={(e) => {
                    const kind = e.target.value as StepKind;
                    const steps = [...editing.steps];
                    steps[i] = {
                      kind,
                      scope: data.kinds[kind].scopes.includes(s.scope)
                        ? s.scope
                        : data.kinds[kind].scopes[0],
                    };
                    setEditing({ ...editing, steps });
                  }}
                  aria-label="Step"
                >
                  {kinds.map(([k, info]) => (
                    <option key={k} value={k}>
                      {info.label}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  size="sm"
                  className="w-36"
                  value={s.scope}
                  onChange={(e) => {
                    const steps = [...editing.steps];
                    steps[i] = { ...s, scope: e.target.value as StepScope };
                    setEditing({ ...editing, steps });
                  }}
                  aria-label="Scope"
                >
                  {data.kinds[s.kind].scopes.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc === "each-task" ? "each task" : "once"}
                    </option>
                  ))}
                </NativeSelect>
                <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground xl:block">
                  {data.kinds[s.kind].description}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                  aria-label="Move up"
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  disabled={i === editing.steps.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label="Move down"
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  onClick={() =>
                    setEditing({
                      ...editing,
                      steps: editing.steps.filter((_, j) => j !== i),
                    })
                  }
                  aria-label="Remove step"
                >
                  <Trash2Icon />
                </Button>
              </div>
            ))}
            <div>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  setEditing({
                    ...editing,
                    steps: [
                      ...editing.steps,
                      { kind: "approval", scope: "once" },
                    ],
                  })
                }
              >
                <PlusIcon /> Add step
              </Button>
            </div>
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
              <Button onClick={() => void save()}>
                <SaveIcon /> Save template
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <EmptyState
          icon={<RouteIcon />}
          title="Flow templates"
          description="A template is the sequence of steps a flow runs. Duplicate a built-in one or create your own."
        />
      )}
    </div>
  );
}

export function FlowsPage({
  flowId,
  navigate,
}: {
  flowId?: string;
  navigate: (p: string) => void;
}) {
  const list = useLoad<Flow[]>("/api/flows");
  const templates = useLoad<Templates>("/api/flows/templates");
  useEvents("flow", (e) => {
    if (e.topic === "flow") {
      list.reload();
    }
  });
  useEvents("run", () => list.reload());
  const items = list.data ?? [];
  const selected = items.find((f) => f.id === flowId) ?? items[0];
  const [watching, setWatching] = useState(false);
  return (
    <div className="page">
      <PageHeader
        title="Flows"
        description="Tasks of a story run one after the other, from implementation to staging, step by step. Start one from a story on the Work items page, or watch a pull request opened outside Orrery."
        actions={
          <Button
            variant="outline"
            onClick={() => setWatching(true)}
            title="Fix checks, conflicts and comments of an existing pull request until it is ready to merge"
          >
            <GitPullRequestIcon /> Watch a pull request
          </Button>
        }
      />
      <WatchPrDialog
        open={watching}
        onClose={() => setWatching(false)}
        navigate={navigate}
      />
      <Tabs defaultValue="flows" className="gap-4">
        <TabsList>
          <TabsTrigger value="flows">Flows</TabsTrigger>
          <TabsTrigger value="templates">Templates</TabsTrigger>
        </TabsList>
        <TabsContent value="flows">
          {list.error && (
            <Alert variant="destructive">
              <AlertDescription>{list.error}</AlertDescription>
            </Alert>
          )}
          {list.data && items.length === 0 && (
            <EmptyState
              icon={<RouteIcon />}
              title="No flows yet"
              description="On Work items, click Flow on a story."
              action={
                <Button onClick={() => navigate("/workitems")}>
                  Go to work items
                </Button>
              }
            />
          )}
          {items.length > 0 && (
            <div className="grid gap-4 xl:grid-cols-[300px_minmax(0,1fr)]">
              <Card className="h-fit gap-0 overflow-hidden py-0">
                {items.map((f) => {
                  const done = f.steps.filter(
                    (s) => s.status === "done" || s.status === "skipped",
                  ).length;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      data-slot="flow-row"
                      className={cn(
                        "flex w-full cursor-pointer flex-col items-stretch gap-1.5 border-b px-4 py-3 text-left text-sm last:border-b-0 hover:bg-muted/40",
                        selected?.id === f.id && "bg-muted/60",
                      )}
                      onClick={() => navigate(`/flows/${f.id}`)}
                    >
                      <span className="truncate font-medium">{f.name}</span>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={FLOW_STATUS[f.status].variant}>
                          {FLOW_STATUS[f.status].label}
                        </Badge>
                        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <span
                            className="block h-full rounded-full bg-emerald-500"
                            style={{
                              width: `${(done / Math.max(1, f.steps.length)) * 100}%`,
                            }}
                          />
                        </span>
                        <span>
                          {done}/{f.steps.length}
                        </span>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {timeAgo(f.createdAt)}
                      </span>
                    </button>
                  );
                })}
              </Card>
              {selected && (
                <FlowDetail
                  flow={selected}
                  onChanged={() => list.reload()}
                  navigate={navigate}
                />
              )}
            </div>
          )}
        </TabsContent>
        <TabsContent value="templates">
          {templates.data && (
            <TemplateEditor
              data={templates.data}
              onSaved={() => templates.reload()}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Takes over a GitHub pull request opened outside Orrery until it is ready to merge. */
function WatchPrDialog({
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
