import {
  ChevronDownIcon,
  ClipboardCheckIcon,
  CodeIcon,
  FlaskConicalIcon,
  GlobeIcon,
  LaptopIcon,
  ListChecksIcon,
  ListTreeIcon,
  RocketIcon,
  ServerIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn, itemRef } from "@/lib/utils";
import {
  ModelSelect,
  rememberModel,
  useCodingModelChoice,
} from "../../components/ModelSelect";
import { e2eAccess, type E2eSummary } from "../e2e/access";
import type {
  RunSnapshot,
  TaskActions,
  TrackerProfile,
  WorkItem,
} from "../../types";
import { ACTIVE, IMPLEMENT_MODES, RowContext } from "./shared";

/** Mounted each time the Implement menu opens, so the model starts on the last one used. */
function ImplementOptions({
  item,
  ctx,
  act,
}: {
  item: WorkItem;
  ctx: RowContext;
  act: (url: string, body: unknown) => Promise<void>;
}) {
  const choice = useCodingModelChoice();
  return (
    <>
      <div className="flex flex-col gap-1 px-2 pt-1 pb-2">
        <span className="text-xs font-medium text-muted-foreground">
          Model for the agents
        </span>
        <ModelSelect choice={choice} size="sm" />
      </div>
      <DropdownMenuSeparator />
      {IMPLEMENT_MODES.map((m) => (
        <DropdownMenuItem
          key={m.mode}
          disabled={!ctx.repo || (m.mode !== "container" && !ctx.hostWorkspace)}
          className="items-start"
          onSelect={() => {
            const model =
              m.mode === "vscode" ? undefined : choice.model || undefined;
            if (model) {
              rememberModel("implement", model);
            }
            void act(`/api/workitems/${item.id}/implement`, {
              area: ctx.area,
              repo: ctx.repo,
              mode: m.mode,
              model,
            });
          }}
        >
          {m.icon}
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">{m.label}</span>
            <span className="text-xs text-muted-foreground">
              {m.mode !== "container" && !ctx.hostWorkspace
                ? "Mount your local folder first (HOST_WORKSPACE_PATH, see README)."
                : m.mode === "vscode"
                  ? `${m.hint(ctx.hostWorkspace ?? "")} Pick the model in VS Code.`
                  : m.hint(ctx.hostWorkspace ?? "")}
            </span>
          </div>
        </DropdownMenuItem>
      ))}
    </>
  );
}

type ActionTone = "neutral" | "info" | "warning" | "danger";

const ACTION_TONE: Record<ActionTone, { tile: string; icon: string }> = {
  neutral: { tile: "bg-muted", icon: "text-muted-foreground" },
  info: { tile: "bg-sky-500/15", icon: "text-sky-600 dark:text-sky-300" },
  warning: {
    tile: "bg-amber-500/15",
    icon: "text-amber-600 dark:text-amber-300",
  },
  danger: { tile: "bg-rose-500/15", icon: "text-rose-600 dark:text-rose-300" },
};

/** The three triggers read as one connected control: Implement, then Test, then Deploy. */
const GROUP_BUTTON =
  "rounded-none first:rounded-l-md last:rounded-r-md [&:not(:first-child)]:-ml-px focus-visible:relative focus-visible:z-10";

function ActionOption({
  icon: Icon,
  tone,
  title,
  tag,
  description,
  disabled,
  onSelect,
}: {
  icon: LucideIcon;
  tone: ActionTone;
  title: string;
  tag?: string;
  description: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      className="items-start gap-3 py-2"
      disabled={disabled}
      onSelect={onSelect}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md",
          ACTION_TONE[tone].tile,
        )}
      >
        <Icon className={cn("size-4", ACTION_TONE[tone].icon)} />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 font-medium">
          {title}
          {tag && (
            <span
              className={cn(
                "rounded px-1.5 text-[10px] font-semibold uppercase tracking-wide",
                ACTION_TONE[tone].tile,
                ACTION_TONE[tone].icon,
              )}
            >
              {tag}
            </span>
          )}
        </span>
        <span className="text-xs leading-snug text-muted-foreground">
          {description}
        </span>
      </span>
    </DropdownMenuItem>
  );
}

function ActionTrigger({
  icon: Icon,
  label,
  busy,
  variant,
  title,
  badge,
  className,
}: {
  icon: LucideIcon;
  label: string;
  busy?: boolean;
  variant: "default" | "outline";
  title: string;
  badge?: ReactNode;
  className?: string;
}) {
  return (
    <DropdownMenuTrigger asChild>
      <Button
        variant={variant}
        size="xs"
        className={className ?? GROUP_BUTTON}
        title={title}
        aria-label={title}
      >
        {busy ? <Spinner className="size-3.5" /> : <Icon />} {label}
        {badge}
        <ChevronDownIcon className="size-3 opacity-70" />
      </Button>
    </DropdownMenuTrigger>
  );
}

const E2E_TONE: Record<string, BadgeVariant> = {
  passed: "success",
  failed: "destructive",
  error: "destructive",
  running: "info",
  waiting: "warning",
  cancelled: "secondary",
};

/** Count of the end-to-end tests, colored by the last run, shown on the Test trigger. */
function E2eCount({ summary }: { summary?: E2eSummary }) {
  return summary ? (
    <Badge
      variant={(summary.status && E2E_TONE[summary.status]) || "secondary"}
      className="px-1.5 py-0 text-[10px]"
      title={`${summary.count} end-to-end test${summary.count > 1 ? "s" : ""}${summary.status ? `, last run ${summary.status}` : ""}`}
    >
      {summary.count}
    </Badge>
  ) : null;
}

function E2eOption({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
  const e2e = ctx.e2eFor(item.id);
  const story =
    item.type.toLowerCase() === "task" ? ctx.storyOf(item) : undefined;
  return (
    <ActionOption
      icon={ListChecksIcon}
      tone="neutral"
      title={e2e ? `End-to-end tests (${e2e.count})` : "End-to-end test"}
      tag="Designer"
      description={
        e2e
          ? `${e2e.status ? `Last run ${e2e.status}. ` : ""}Open, edit or run the tests of ${itemRef(item)}${item.type.toLowerCase() === "task" ? "" : " and its tasks"}.`
          : `Design or record steps across APIs, the browser, messages and databases; replay them on any environment with evidence.${story ? ` Also listed on ${itemRef(story)}.` : ""}`
      }
      onSelect={() => ctx.onE2e(item)}
    />
  );
}

const ENV_LABEL = { dev: "Dev", staging: "Staging" } as const;

function E2eRunOption({
  item,
  ctx,
  environment,
}: {
  item: WorkItem;
  ctx: RowContext;
  environment: "dev" | "staging";
}) {
  const story = ctx.storyOf(item);
  const tests = story ? ctx.e2eFor(story.id) : undefined;
  return (
    <ActionOption
      icon={ListChecksIcon}
      tone="neutral"
      title="Run the story's E2E tests"
      tag={ENV_LABEL[environment]}
      disabled={!story || !tests}
      description={
        !story
          ? "This task has no user story or bug above it."
          : tests
            ? `Runs the ${tests.count} end-to-end test${tests.count > 1 ? "s" : ""} of ${itemRef(story)} on ${ENV_LABEL[environment]} and records the runs on ${itemRef(item)} as evidence.`
            : `${itemRef(story)} has no end-to-end test yet: design them from its Test menu.`
      }
      onSelect={() => story && ctx.onRunStoryE2e(item, story, environment)}
    />
  );
}

/** The Test menu of stories and bugs: their tests are end-to-end tests, with the ones of their tasks. */
export function StoryTestMenu({ item, ctx }: { item: WorkItem; ctx: RowContext }) {
  return (
    <DropdownMenu>
      <ActionTrigger
        icon={FlaskConicalIcon}
        label="Test"
        variant="outline"
        className=""
        title={`Test ${itemRef(item)}`}
        badge={<E2eCount summary={ctx.e2eFor(item.id)} />}
      />
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel>Test {itemRef(item)}</DropdownMenuLabel>
        <E2eOption item={item} ctx={ctx} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TaskActionBar({
  item,
  ctx,
  actions,
  runs,
  act,
}: {
  item: WorkItem;
  ctx: RowContext;
  actions: TaskActions;
  runs: RunSnapshot[];
  act: (url: string, body: unknown) => Promise<void>;
}) {
  const [confirmFa, setConfirmFa] = useState(false);
  const busy = (kind: RunSnapshot["kind"]): boolean =>
    runs.some((r) => r.kind === kind && ACTIVE.includes(r.status));
  const test = (body: Record<string, unknown>): void =>
    void act(`/api/workitems/${item.id}/test`, { area: ctx.area, ...body });
  const own = ctx.e2eFor(item.id);
  const e2e = e2eAccess(item, actions, own);
  const story = e2e?.kind === "run" ? ctx.storyOf(item) : undefined;
  const badge =
    e2e?.kind === "run" ? (story ? ctx.e2eFor(story.id) : undefined) : own;
  return (
    <>
      <div
        role="group"
        aria-label={`Actions for task ${item.id}`}
        className="inline-flex items-center"
      >
        {actions.implement && (
          <DropdownMenu>
            <ActionTrigger
              icon={CodeIcon}
              label="Implement"
              variant="default"
              busy={busy("implement")}
              title={
                busy("implement")
                  ? `An implementation of ${itemRef(item)} is running`
                  : ctx.repo
                    ? `Implement ${itemRef(item)} in ${ctx.repo}`
                    : `Implement ${itemRef(item)}`
              }
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>
                Implement {itemRef(item)}
                {ctx.repo && <> in {ctx.repo}</>}
              </DropdownMenuLabel>
              {!ctx.repo && (
                <div className="mx-1 mb-1 flex items-start gap-2 rounded-md bg-amber-500/15 px-2 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                  <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
                  Pick a repository in the toolbar to enable these options.
                </div>
              )}
              <DropdownMenuSeparator />
              <ImplementOptions item={item} ctx={ctx} act={act} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {(actions.test.length > 0 || e2e) && (
          <DropdownMenu>
            <ActionTrigger
              icon={FlaskConicalIcon}
              label="Test"
              variant="outline"
              busy={busy("test")}
              title={
                busy("test")
                  ? `A test of ${itemRef(item)} is running`
                  : `Test ${itemRef(item)}`
              }
              badge={<E2eCount summary={badge} />}
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>Test {itemRef(item)}</DropdownMenuLabel>
              {actions.test.includes("local") && (
                <ActionOption
                  icon={LaptopIcon}
                  tone="neutral"
                  title="Feature branch"
                  tag="Local"
                  disabled={!ctx.repo}
                  description={
                    ctx.repo
                      ? `Pulls the latest branch of ${itemRef(item)} from ${ctx.repo}, runs it here and tests with curl or Playwright.`
                      : "Pick a repository in the toolbar first."
                  }
                  onSelect={() =>
                    test({ environment: "local", repo: ctx.repo })
                  }
                />
              )}
              {actions.test.includes("dev") && (
                <ActionOption
                  icon={ServerIcon}
                  tone="info"
                  title="Technical test"
                  tag="Dev"
                  description="Runs the test cases against DEV and documents them in Confluence."
                  onSelect={() => test({ environment: "dev" })}
                />
              )}
              {actions.test.includes("staging") && (
                <>
                  <DropdownMenuSeparator />
                  <ActionOption
                    icon={ClipboardCheckIcon}
                    tone="warning"
                    title="FA test"
                    tag="Staging"
                    description="Functional acceptance test on staging. Asks you to confirm first."
                    onSelect={() => setConfirmFa(true)}
                  />
                </>
              )}
              {actions.test.length > 0 && e2e && <DropdownMenuSeparator />}
              {e2e?.kind === "design" && <E2eOption item={item} ctx={ctx} />}
              {e2e?.kind === "run" && (
                <E2eRunOption
                  item={item}
                  ctx={ctx}
                  environment={e2e.environment}
                />
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {actions.deploy.length > 0 && (
          <DropdownMenu>
            <ActionTrigger
              icon={RocketIcon}
              label="Deploy"
              variant="outline"
              title={`Release ${itemRef(item)} through the GitOps repository`}
            />
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel>Release {itemRef(item)}</DropdownMenuLabel>
              {actions.deploy.includes("stg") && (
                <ActionOption
                  icon={RocketIcon}
                  tone="warning"
                  title="Release the dev tag"
                  tag="Staging"
                  description="Promotes the component from dev to stg. You review the plan before anything starts."
                  onSelect={() => ctx.onDeploy(item, "stg")}
                />
              )}
              {actions.deploy.includes("prd") && (
                <>
                  {actions.deploy.includes("stg") && <DropdownMenuSeparator />}
                  <ActionOption
                    icon={GlobeIcon}
                    tone="danger"
                    title="Release the stg tag"
                    tag="Production"
                    description="Promotes the component from stg to prd. Customer facing, so check the plan carefully."
                    onSelect={() => ctx.onDeploy(item, "prd")}
                  />
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <Dialog open={confirmFa} onOpenChange={setConfirmFa}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Run the FA test on staging?</DialogTitle>
            <DialogDescription>
              The agent runs the functional acceptance cases of {itemRef(item)}{" "}
              against staging and documents the result. {item.title}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmFa(false)}>
              Cancel
            </Button>
            <Button
              autoFocus
              onClick={() => {
                setConfirmFa(false);
                test({ environment: "staging" });
              }}
            >
              <ClipboardCheckIcon /> Run FA test
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function SubtaskDialog({
  item,
  profile,
  onClose,
  onStart,
}: {
  item: WorkItem;
  profile?: TrackerProfile;
  onClose: () => void;
  onStart: (instructions: string) => void;
}) {
  const [instructions, setInstructions] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onStart(instructions.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ListTreeIcon className="size-5 text-primary" /> Task{" "}
              {itemRef(item)} with an agent
            </DialogTitle>
            <DialogDescription>{item.title}</DialogDescription>
          </DialogHeader>
          <Alert>
            <AlertDescription>
              Starting this launches an agent right away. It reads the item and
              the relevant code, proposes the{" "}
              {(profile?.child.plural ?? "tasks").toLowerCase()} and discusses
              them with you in the run. Nothing is created in{" "}
              {profile?.label ?? "the tracker"} until you approve the split.
            </AlertDescription>
          </Alert>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor={`subtask-instructions-${item.id}`}
              className="text-sm font-medium"
            >
              Instructions for the agent{" "}
              <span className="font-normal text-muted-foreground">
                (optional)
              </span>
            </label>
            <Textarea
              id={`subtask-instructions-${item.id}`}
              autoFocus
              rows={5}
              maxLength={4000}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  onStart(instructions.trim());
                }
              }}
              placeholder="For example: one task per repository, keep the backend and the UI separate, the API contract is already agreed."
            />
            <span className="text-xs text-muted-foreground">
              The agent takes these into account when it splits the item.
              Ctrl+Enter starts it.
            </span>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">
              <ListTreeIcon /> Start tasking
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
