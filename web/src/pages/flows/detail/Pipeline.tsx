import { ArrowRightIcon, ExternalLinkIcon } from "lucide-react";
import {
  type CSSProperties,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { StepPeek } from "../../../components/StepPeek";
import { Flow, PEEK_ROOM, PEEK_WIDTH, STEP_STYLE, StepIcon, StepStatus, progressLine, stages, stepLabel } from "../shared";

export function Pipeline({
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
