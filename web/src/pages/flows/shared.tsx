import {
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleXIcon,
  ClockIcon,
  SkipForwardIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { timeAgo } from "../../api";

export const DONE_STATES = /^(done|closed|removed|completed|resolved)$/i;

export type StepKind =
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

export type StepScope = "each-task" | "once";

export type StepStatus =
  | "pending"
  | "running"
  | "waiting"
  | "attention"
  | "done"
  | "skipped"
  | "failed";

export type PrMode = "per-task" | "single";

export interface TemplateStep {
  kind: StepKind;
  scope: StepScope;
}

export interface FlowTemplate {
  id: string;
  name: string;
  steps: TemplateStep[];
  builtIn?: boolean;
}

export interface KindInfo {
  label: string;
  scopes: StepScope[];
  description: string;
}

export interface Templates {
  templates: FlowTemplate[];
  kinds: Record<StepKind, KindInfo>;
}

export interface FlowStep {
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

export interface TestFinding {
  id: string;
  title: string;
  severity: "blocker" | "major" | "minor";
  expected?: string;
  actual?: string;
  evidence?: string;
}

/** Fix cycles a technical test can start (MAX_TEST_FIX_CYCLES on the server). */
export const MAX_TEST_FIX_CYCLES = 2;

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
export function progressLine(p?: StepProgress): string | undefined {
  const first = p?.items[0];
  return (
    p?.summary ??
    (first
      ? `${first.label}${first.detail ? `: ${first.detail}` : ""}`
      : undefined)
  );
}

export function ProgressList({ progress }: { progress: StepProgress }) {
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
export const inMergeQueue = (s: FlowStep): boolean =>
  s.kind === "merge" && s.status === "waiting" && !!s.state?.queued;

export const stepLabel = (s: FlowStep): string =>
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

export const FLOW_STATUS: Record<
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

export const STEP_STYLE: Record<StepStatus, { ring: string; label: string }> = {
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

export function StepIcon({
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
export function stages(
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
export const PEEK_WIDTH = 416;

export const PEEK_ROOM = 360;
