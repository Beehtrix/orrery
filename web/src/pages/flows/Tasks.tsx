import { GripVerticalIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { NativeSelect } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { KindInfo, PrMode, StepKind, TemplateStep } from "./shared";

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

export const isProcessTask = (title: string): boolean =>
  PROCESS_TASK.test(title.trim()) ||
  PROCESS_STEPS.some(([re]) => re.test(title.trim()));

const processStepOf = (title: string): StepKind | undefined =>
  PROCESS_STEPS.find(([re]) => re.test(title.trim()))?.[1];

export interface TaskRow {
  id: number;
  title: string;
  repo: string;
  picked: boolean;
  done: boolean;
  /** Editing a flow: the task already has steps that started. */
  started?: boolean;
}

/** Steps of a template for the picked tasks, as in the server's expandTemplate. */
export function previewSteps(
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
export function PrModeChoice({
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
export function pickedFirst<T extends { picked: boolean }>(list: T[]): T[] {
  return [...list.filter((t) => t.picked), ...list.filter((t) => !t.picked)];
}

/** Tasks of a flow, in the order they run: drag handle (or arrow keys), include checkbox, repository. */
export function FlowTaskList({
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
