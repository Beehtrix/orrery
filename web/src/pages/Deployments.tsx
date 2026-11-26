import {
  BanIcon,
  BellIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleXIcon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  PlusIcon,
  RefreshCwIcon,
  RocketIcon,
  SendIcon,
  TimerIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import { cn, itemRef } from "@/lib/utils";
import { get, post, put, timeAgo, useEvents, useLoad } from "../api";
import {
  type ComponentGroup,
  ComponentPicker,
} from "../components/ComponentPicker";
import {
  CreatedTaskNote,
  DeployTaskOffer,
  isTask,
  NewTaskForm,
} from "../components/DeployTask";
import { PeoplePicker } from "../components/PeoplePicker";
import { RELEASE_LINK, WatchReleaseForm } from "../components/WatchRelease";
import {
  type WorkItemGroup,
  type WorkItemHit,
  WorkItemPicker,
} from "../components/WorkItemPicker";
import type { PersonRef, SettingsView } from "../types";

export type DeployEnv = "stg" | "prd";
export type DeployMode = "start" | "watch";
type DeployStatus =
  | "queued"
  | "awaiting-approval"
  | "ready-to-merge"
  | "merged"
  | "deployed"
  | "failed"
  | "cancelled";

interface LinkedPr {
  source: "ado" | "github";
  repo: string;
  number: number;
  url: string;
  title: string;
  merged: boolean;
  tag?: string;
  fromParent?: boolean;
}

export interface ComponentState {
  component: string;
  services: string[];
  dev?: string;
  stg?: string;
  prd?: string;
}

export interface Analysis {
  workItem: { id: number; title: string; type: string; parentId?: number };
  prs: LinkedPr[];
  taskTag?: string;
  componentTags: Record<string, string>;
  components: string[];
  suggested: string[];
  remembered: boolean;
  repos: string[];
  states: ComponentState[];
}

interface Contributor {
  name: string;
  approved: boolean;
  vote?: number;
}

interface Reviewer {
  name: string;
  email: string;
  vote: number;
  required: boolean;
}

export interface Deployment {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: DeployStatus;
  env: DeployEnv;
  component: string;
  services: string[];
  workItemId?: number;
  workItemTitle?: string;
  taskTag?: string;
  releaseTag: string;
  previousTag?: string;
  runId?: number;
  runUrl?: string;
  pr?: {
    id: number;
    title: string;
    status: string;
    url: string;
    reviewers: Reviewer[];
    contributors?: Contributor[];
  };
  approved: boolean;
  mergedAt?: number;
  bypassed?: boolean;
  rollout?: {
    method: string;
    checkedAt: number;
    ok: boolean;
    detail: string;
    versions?: { service: string; version: string }[];
  };
  error?: string;
  events: { at: number; text: string; level?: string }[];
  /** Started outside Orrery and tracked from a link. */
  watched?: { from: "run" | "pr"; url: string; startedAt: number };
  warning?: string;
  announcement?: Announcement;
  /** The announcement, or a draft built from the deployment when none was prepared. */
  draft: Announcement;
  argocd: { service: string; url: string }[];
}

interface Announcement {
  status: "pending" | "held" | "sent" | "skipped" | "failed";
  title: string;
  text: string;
  people: { name: string; email?: string }[];
  sendAt?: number;
  sentAt?: number;
  error?: string;
}

export const ENV_NAME: Record<DeployEnv, string> = {
  stg: "Staging",
  prd: "Production",
};

function versionParts(tag?: string): number[] {
  return (/(\d+(?:\.\d+)*)/.exec(tag ?? "")?.[1] ?? "")
    .split(".")
    .filter(Boolean)
    .map(Number);
}

function compareVersions(a?: string, b?: string): number {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) {
      return d;
    }
  }
  return 0;
}

const STATUS: Record<
  DeployStatus,
  {
    label: string;
    variant: "info" | "warning" | "success" | "destructive" | "secondary";
  }
> = {
  queued: { label: "Pipeline running", variant: "info" },
  "awaiting-approval": { label: "Awaiting approval", variant: "warning" },
  "ready-to-merge": { label: "Ready to merge", variant: "success" },
  merged: { label: "Rolling out", variant: "info" },
  deployed: { label: "Deployed", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  cancelled: { label: "Stopped", variant: "secondary" },
};

/** Warnings about what the release will contain compared to the task. */
function releaseWarnings(
  env: DeployEnv,
  a: Analysis,
  taskTag: string | undefined,
  state?: ComponentState,
): string[] {
  const out: string[] = [];
  const release = env === "stg" ? state?.dev : state?.stg;
  const current = env === "stg" ? state?.stg : state?.prd;
  if (!a.prs.some((p) => p.merged)) {
    out.push("No merged pull request is linked to this task (or its parent).");
  } else if (!taskTag) {
    out.push(
      "No tag of this component was found on the merge commit of the task PRs; the release takes the latest tag anyway.",
    );
  }
  if (state && !release) {
    out.push(
      `No tag found for this component on the ${env === "stg" ? "dev" : "stg"} branch.`,
    );
  }
  if (taskTag && release) {
    const d = compareVersions(release, taskTag);
    if (d > 0) {
      out.push(
        `${env === "stg" ? "dev" : "Staging"} is at ${release}, ahead of the task tag ${taskTag}: the release also includes later changes.`,
      );
    } else if (d < 0) {
      out.push(
        env === "stg"
          ? `dev is at ${release}, older than the task tag ${taskTag}: the build may not be published yet.`
          : `Staging is at ${release}: the task tag ${taskTag} is not on staging yet.`,
      );
    }
  }
  if (release && current && compareVersions(current, release) >= 0) {
    out.push(
      `${ENV_NAME[env]} already runs ${current}${compareVersions(current, release) > 0 ? `, which includes ${release}` : ""}.`,
    );
  }
  return out;
}

export function DeployDialog({
  workItem: givenItem,
  env: givenEnv,
  area,
  picking = false,
  mode = "start",
  onModeChange,
  watchUrl,
  onClose,
  navigate,
}: {
  workItem?: { id: number; key?: string; title: string };
  env: DeployEnv;
  area?: string;
  /** Opened from the Deployments page: the user picks the work item (required, for tracking) and the environment here. */
  picking?: boolean;
  /** From the Deployments page: start a release, or watch one started elsewhere. */
  mode?: DeployMode;
  onModeChange?: (mode: DeployMode) => void;
  /** Link the watch mode opens with (pasted on the page). */
  watchUrl?: string;
  onClose: () => void;
  navigate: (p: string) => void;
}) {
  const [pickedItem, setPickedItem] = useState<WorkItemHit>();
  const [pickedEnv, setPickedEnv] = useState<DeployEnv>(givenEnv);
  const [newTask, setNewTask] = useState<{ parent?: WorkItemHit }>();
  const [createdTask, setCreatedTask] = useState<WorkItemHit>();
  const workItem = picking ? pickedItem : givenItem;
  const env = picking ? pickedEnv : givenEnv;
  const history = useLoad<{ items: Deployment[] }>(
    picking ? "/api/deploy" : undefined,
  );
  const pipeline = useLoad<string[]>(
    picking ? `/api/deploy/components?env=${env}` : undefined,
    [env],
  );
  const waiting = useLoad<{ items: WorkItemHit[] }>(
    picking
      ? `/api/workitems/deploy-suggestions?env=${env}${area ? `&area=${encodeURIComponent(area)}` : ""}`
      : undefined,
    [env, area],
  );
  const stateCache = useRef(new Map<string, ComponentState>());
  const [analysis, setAnalysis] = useState<Analysis>();
  const [error, setError] = useState<string>();
  const [component, setComponent] = useState("");
  const [state, setState] = useState<ComponentState>();
  const [loadingState, setLoadingState] = useState(false);
  const [remember, setRemember] = useState(true);
  const [starting, setStarting] = useState(false);
  const [signOff, setSignOff] = useState<PersonRef[]>([]);
  const settings = useLoad<SettingsView>(
    workItem && env === "prd" ? "/api/settings" : undefined,
    [workItem, env],
  );
  const areaConfig =
    settings.data &&
    (settings.data.areas.find((a) => a.name === area) ??
      settings.data.areas.find((a) => a.name === settings.data?.activeArea) ??
      settings.data.areas[0]);
  const askSignOff =
    env === "prd" && !!areaConfig && !areaConfig.signOff?.length;

  useEffect(() => {
    setAnalysis(undefined);
    setError(undefined);
    setSignOff([]);
    // From the Deployments page the user may pick the component before the work item; keep it.
    if (!picking) {
      setComponent("");
    }
    if (!workItem) {
      return;
    }
    let stale = false;
    get<Analysis>(`/api/deploy/analyze?workItemId=${workItem.id}&env=${env}`)
      .then((a) => {
        if (stale) {
          return;
        }
        a.states.forEach((s) => stateCache.current.set(s.component, s));
        setAnalysis(a);
        if (a.suggested.length === 1) {
          setComponent((cur) => cur || a.suggested[0]);
        }
      })
      .catch((e: Error) => !stale && setError(e.message));
    return () => {
      stale = true;
    };
  }, [workItem, env, picking]);

  useEffect(() => {
    const known = component ? stateCache.current.get(component) : undefined;
    setState(known);
    if (!component || known) {
      return;
    }
    let stale = false;
    setLoadingState(true);
    get<ComponentState>(
      `/api/deploy/components/${encodeURIComponent(component)}`,
    )
      .then((s) => {
        stateCache.current.set(component, s);
        if (!stale) {
          setState(s);
        }
      })
      .catch((e: Error) => !stale && setError(e.message))
      .finally(() => !stale && setLoadingState(false));
    return () => {
      stale = true;
    };
  }, [component]);

  const pick = (c: string): void => setComponent(c);

  /** A task created or found from the dialog becomes the release's work item. */
  const adoptTask = (task: WorkItemHit, created: boolean): void => {
    setNewTask(undefined);
    setCreatedTask(created ? task : undefined);
    setPickedItem(task);
    if (created) {
      waiting.reload();
    }
  };

  const release = env === "stg" ? state?.dev : state?.stg;
  const taskTag =
    analysis && component
      ? (analysis.componentTags[component] ?? analysis.taskTag)
      : undefined;
  const warnings = analysis
    ? releaseWarnings(env, analysis, taskTag, state)
    : [];
  const repo = analysis?.repos.length === 1 ? analysis.repos[0] : undefined;
  const canRemember =
    !!repo && !!component && !analysis?.suggested.includes(component);
  const past = history.data?.items ?? [];
  const componentGroups: ComponentGroup[] = [
    ...(analysis?.suggested.length
      ? [
          {
            label: "Matches the work item's pull requests",
            items: analysis.suggested,
          },
        ]
      : []),
    {
      label: `Recently deployed to ${ENV_NAME[env].toLowerCase()}`,
      items: [
        ...new Set(past.filter((d) => d.env === env).map((d) => d.component)),
      ]
        .filter((c) => !analysis?.suggested.includes(c))
        .slice(0, 5),
    },
  ];
  const deployedWith: WorkItemHit[] = [];
  for (const d of past.filter(
    (x) => x.component === component && x.workItemId,
  )) {
    if (
      deployedWith.length < 5 &&
      !deployedWith.some((h) => h.id === d.workItemId)
    ) {
      deployedWith.push({
        id: d.workItemId!,
        title: d.workItemTitle ?? `#${d.workItemId}`,
        type: "",
        hint: `${d.env} ${timeAgo(d.createdAt)}`,
      });
    }
  }
  const workItemGroups: WorkItemGroup[] = [
    {
      label: `Waiting for deploy to ${ENV_NAME[env].toLowerCase()} this sprint`,
      items: waiting.data?.items ?? [],
    },
    ...(component
      ? [{ label: `Deployed with ${component} before`, items: deployedWith }]
      : []),
  ];
  const tags = state && (
    <section className="grid grid-cols-3 gap-2 text-sm">
      {(["dev", "stg", "prd"] as const).map((b) => (
        <div
          key={b}
          className={cn(
            "rounded-md border px-3 py-2",
            ((env === "stg" && b === "dev") ||
              (env === "prd" && b === "stg")) &&
              "border-primary/60 bg-primary/5",
          )}
        >
          <div className="text-xs text-muted-foreground uppercase">{b}</div>
          <div className="font-mono">{state[b] ?? "-"}</div>
        </div>
      ))}
      <div className="col-span-3 text-xs text-muted-foreground">
        Services: {state.services.join(", ") || "none found"}
        {taskTag && ` · Task tag: ${taskTag}`}
      </div>
    </section>
  );
  const readingTags = loadingState && (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner className="size-3.5" /> Reading tags...
    </div>
  );

  const start = async (): Promise<void> => {
    if (!workItem || !analysis) {
      return;
    }
    if (
      !confirm(
        `Queue the ${env === "stg" ? "dev-to-stg" : "stg-to-prd"} release pipeline for ${component} ${release}?`,
      )
    ) {
      return;
    }
    setStarting(true);
    try {
      if (askSignOff && areaConfig && signOff.length) {
        await put(
          `/api/areas/${encodeURIComponent(areaConfig.name)}/sign-off`,
          { signOff },
        );
      }
      const d = await post<Deployment>("/api/deploy", {
        env,
        component,
        workItemId: workItem.id,
        workItemTitle: analysis.workItem.title,
        taskTag,
        repo,
        remember: canRemember && remember,
        area: areaConfig?.name,
      });
      onClose();
      navigate(`/deployments/${d.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const watching = picking && mode === "watch";
  return (
    <Dialog
      open={picking || !!workItem}
      onOpenChange={(open) => !open && onClose()}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RocketIcon className="size-5 text-primary" />{" "}
            {picking
              ? "New deployment"
              : `Deploy to ${ENV_NAME[env].toLowerCase()}`}
          </DialogTitle>
          <DialogDescription>
            {!picking
              ? `${workItem ? itemRef(workItem) : ""} ${workItem?.title}`
              : watching
                ? "Track a release someone else started, from where it is: approvals, merge and rollout continue here."
                : "Pick the component and the task or user story it ships; suggestions come from this sprint and past deployments."}
          </DialogDescription>
        </DialogHeader>
        {picking && (
          <div
            role="tablist"
            aria-label="Deployment mode"
            className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
          >
            {(
              [
                ["start", <RocketIcon key="i" />, "Start a release"],
                ["watch", <EyeIcon key="i" />, "Watch a release"],
              ] as const
            ).map(([m, icon, label]) => (
              <button
                key={m}
                type="button"
                role="tab"
                data-slot="mode-tab"
                aria-selected={mode === m}
                onClick={() => onModeChange?.(m)}
                className={cn(
                  "flex h-8 cursor-pointer items-center justify-center gap-2 rounded-md text-sm font-medium text-muted-foreground transition-colors hover:text-foreground [&>svg]:size-4",
                  mode === m && "bg-background text-foreground shadow-sm",
                )}
              >
                {icon} {label}
              </button>
            ))}
          </div>
        )}
        {watching && (
          <WatchReleaseForm
            initialUrl={watchUrl}
            area={area}
            onClose={onClose}
            navigate={navigate}
          />
        )}
        {picking && !watching && (
          <>
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">Environment</h3>
              <div
                role="radiogroup"
                aria-label="Environment"
                className="grid grid-cols-2 gap-2"
              >
                {(["stg", "prd"] as const).map((e) => (
                  <Button
                    key={e}
                    role="radio"
                    aria-checked={pickedEnv === e}
                    variant="outline"
                    className={cn(
                      "h-auto flex-col items-start gap-0.5 px-3 py-2 text-left",
                      pickedEnv === e &&
                        (e === "prd"
                          ? "border-rose-500/70 bg-rose-500/10 dark:bg-rose-500/10"
                          : "border-primary/70 bg-primary/10 dark:bg-primary/10"),
                    )}
                    onClick={() => setPickedEnv(e)}
                  >
                    <span className="font-medium">{ENV_NAME[e]}</span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {e === "stg"
                        ? "Releases the dev tag"
                        : "Releases the stg tag, customer facing"}
                    </span>
                  </Button>
                ))}
              </div>
            </section>
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">Component</h3>
              <ComponentPicker
                value={component}
                components={pipeline.data}
                groups={componentGroups}
                loading={pipeline.loading}
                error={pipeline.error}
                onChange={pick}
              />
              {canRemember && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={remember}
                    onCheckedChange={(v) => setRemember(v === true)}
                  />{" "}
                  Remember {component} for {repo}
                </label>
              )}
              {readingTags}
              {tags}
            </section>
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">
                Task or user story{" "}
                <span className="font-normal text-muted-foreground">
                  (required, to track the release)
                </span>
              </h3>
              {newTask ? (
                <NewTaskForm
                  env={env}
                  area={area}
                  parent={newTask.parent}
                  onCancel={() => setNewTask(undefined)}
                  onDone={adoptTask}
                />
              ) : (
                <>
                  <WorkItemPicker
                    area={area}
                    value={pickedItem}
                    suggestions={workItemGroups}
                    loadingSuggestions={waiting.loading}
                    onChange={(hit) => {
                      setCreatedTask(undefined);
                      setPickedItem(hit);
                    }}
                  />
                  {pickedItem && !isTask(pickedItem) && (
                    <DeployTaskOffer
                      item={pickedItem}
                      env={env}
                      area={area}
                      onUse={adoptTask}
                      onCustomize={(parent) => setNewTask({ parent })}
                    />
                  )}
                  {pickedItem && createdTask?.id === pickedItem.id && (
                    <CreatedTaskNote task={createdTask} />
                  )}
                  {!pickedItem && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="self-start text-muted-foreground"
                      onClick={() => setNewTask({})}
                    >
                      <PlusIcon /> No task yet? Create it under its user story
                    </Button>
                  )}
                </>
              )}
              {waiting.error && (
                <p className="text-xs text-muted-foreground">
                  Sprint suggestions unavailable: {waiting.error}
                </p>
              )}
            </section>
          </>
        )}
        {!watching && (
          <>
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {workItem && !analysis && !error && (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner /> Reading the linked pull requests and the GitOps
                repository tags...
              </div>
            )}
            {analysis && (
              <>
                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium">Pull requests</h3>
                  {analysis.prs.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      No pull request links this task or its parent.
                    </p>
                  )}
                  {analysis.prs.map((p) => (
                    <div
                      key={`${p.repo}#${p.number}`}
                      className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm"
                    >
                      <GitPullRequestIcon className="size-4 shrink-0 text-muted-foreground" />
                      <a
                        href={p.url}
                        target="_blank"
                        rel="noreferrer"
                        className="min-w-0 flex-1 truncate"
                        title={p.title}
                      >
                        {p.repo} #{p.number} {p.title}
                      </a>
                      {p.fromParent && <Badge variant="outline">parent</Badge>}
                      <Badge variant={p.merged ? "success" : "secondary"}>
                        {p.merged ? "merged" : "open"}
                      </Badge>
                      {p.tag && <Badge variant="info">{p.tag}</Badge>}
                    </div>
                  ))}
                </section>
                <section
                  className={cn("flex flex-col gap-2", picking && "hidden")}
                >
                  <h3 className="text-sm font-medium">Component</h3>
                  <NativeSelect
                    value={component}
                    onChange={(e) => pick(e.target.value)}
                    aria-label="Component"
                  >
                    <option value="">Select a component...</option>
                    {analysis.suggested.length > 0 && (
                      <optgroup label="Matches the PR repository">
                        {analysis.suggested.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="All components of the release pipeline">
                      {analysis.components
                        .filter((c) => !analysis.suggested.includes(c))
                        .map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                    </optgroup>
                  </NativeSelect>
                  {analysis.suggested.length !== 1 && !component && (
                    <p className="text-xs text-muted-foreground">
                      {analysis.suggested.length
                        ? "Several components match; pick the one to deploy."
                        : `The component of ${repo ?? "this task"} is not known yet; pick it once and it is remembered.`}
                    </p>
                  )}
                  {canRemember && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={remember}
                        onCheckedChange={(v) => setRemember(v === true)}
                      />{" "}
                      Remember {component} for {repo}
                    </label>
                  )}
                </section>
                {!picking && readingTags}
                {!picking && tags}
                {component &&
                  warnings.map((w) => (
                    <Alert key={w} variant="warning">
                      <TriangleAlertIcon />
                      <AlertDescription>{w}</AlertDescription>
                    </Alert>
                  ))}
                {env === "prd" && areaConfig && !askSignOff && (
                  <section className="flex flex-col gap-1.5">
                    <h3 className="text-sm font-medium">Sign-off</h3>
                    <p className="text-xs text-muted-foreground">
                      Tagged in the release announcement to approve it:{" "}
                      {areaConfig.signOff?.map((p) => p.name).join(", ")}.
                      Change them in Settings, {areaConfig.name} area.
                    </p>
                  </section>
                )}
                {askSignOff && areaConfig && (
                  <section className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
                    <div className="flex items-start gap-2">
                      <UsersIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <div className="flex flex-col gap-0.5">
                        <h3 className="text-sm font-medium">
                          Who signs off production releases?
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          The {areaConfig.name} area has no sign-off members
                          yet. Pick the PO/FA who approve production releases:
                          they are tagged in the release announcement and saved
                          for the area when you start. Optional, you can deploy
                          without them.
                        </p>
                      </div>
                    </div>
                    <PeoplePicker
                      area={areaConfig.name}
                      value={signOff}
                      onChange={setSignOff}
                      placeholder="Search the PO/FA by name"
                    />
                  </section>
                )}
              </>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button
                disabled={!analysis || !component || !release || starting}
                onClick={() => void start()}
              >
                {starting ? <Spinner /> : <RocketIcon />} Start{" "}
                {release ? `${release} to ${env}` : ""}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Step({
  done,
  active,
  failed,
  title,
  children,
}: {
  done: boolean;
  active: boolean;
  failed?: boolean;
  title: string;
  children?: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 shrink-0">
        {failed ? (
          <CircleXIcon className="size-5 text-destructive" />
        ) : done ? (
          <CheckCircle2Icon className="size-5 text-emerald-500" />
        ) : active ? (
          <Spinner className="size-5 text-sky-500" />
        ) : (
          <CircleDashedIcon className="size-5 text-muted-foreground" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1 pb-4">
        <span
          className={cn(
            "text-sm font-medium",
            !done && !active && "text-muted-foreground",
          )}
        >
          {title}
        </span>
        {children}
      </div>
    </li>
  );
}

function voteText(vote?: number): string {
  if (vote === undefined) {
    return "not a reviewer yet";
  }
  if (vote >= 10) {
    return "approved";
  }
  if (vote >= 5) {
    return "approved with suggestions";
  }
  if (vote <= -10) {
    return "rejected";
  }
  return vote < 0 ? "waiting for author" : "no vote yet";
}

type RowState = "approved" | "waiting" | "rejected";
const ROW_ORDER: Record<RowState, number> = {
  rejected: 0,
  waiting: 1,
  approved: 2,
};

/** Contributors of the release (plus reviewers who are not contributors), the ones still needed first. */
function contributorRows(
  pr: NonNullable<Deployment["pr"]>,
): { name: string; state: RowState; label: string }[] {
  const contributors = pr.contributors ?? [];
  const key = (s: string): string => s.toLowerCase().replace(/[^a-z]/g, "");
  const rows = contributors.map((c) => ({
    name: c.name,
    state: ((c.vote ?? 0) < 0
      ? "rejected"
      : c.approved
        ? "approved"
        : "waiting") as RowState,
    label:
      c.approved && (c.vote ?? 0) < 5 ? "ticked in the PR" : voteText(c.vote),
  }));
  const others = pr.reviewers
    .filter((r) => !contributors.some((c) => key(c.name) === key(r.name)))
    .map((r) => ({
      name: r.name,
      state: (r.vote < 0
        ? "rejected"
        : r.vote >= 5
          ? "approved"
          : "waiting") as RowState,
      // With a contributor list, other reviewers do not block unless they reject.
      label: contributors.length
        ? `reviewer, ${voteText(r.vote)}${r.vote === 0 ? " (optional)" : ""}`
        : voteText(r.vote),
    }));
  return [...rows, ...others].sort(
    (a, b) => ROW_ORDER[a.state] - ROW_ORDER[b.state],
  );
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Full Teams message: editable title and text, who gets tagged, and the auto-send countdown. */
function AnnouncementEditor({
  d,
  onChanged,
  onDone,
}: {
  d: Deployment;
  onChanged: (d: Deployment) => void;
  onDone?: () => void;
}) {
  const a = d.draft;
  const [title, setTitle] = useState(a.title);
  const [text, setText] = useState(a.text);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"send" | "skip">();
  const [error, setError] = useState<string>();
  const now = useNow(a.status === "pending");
  useEffect(() => {
    if (!dirty) {
      setTitle(a.title);
      setText(a.text);
    }
  }, [a.title, a.text, dirty]);

  const edit = (patch: { title?: string; text?: string }): void => {
    if (patch.title !== undefined) {
      setTitle(patch.title);
    }
    if (patch.text !== undefined) {
      setText(patch.text);
    }
    if (!dirty) {
      setDirty(true);
      // The first edit stops the countdown on the server.
      if (a.status === "pending") {
        void put<Deployment>(`/api/deploy/${d.id}/announcement`, {
          title: patch.title ?? title,
          text: patch.text ?? text,
        })
          .then(onChanged)
          .catch((e: Error) => setError(e.message));
      }
    }
  };
  const run = async (kind: "send" | "skip"): Promise<void> => {
    setBusy(kind);
    setError(undefined);
    try {
      const next =
        kind === "send"
          ? await post<Deployment>(`/api/deploy/${d.id}/announcement/send`, {
              title,
              text,
            })
          : await post<Deployment>(`/api/deploy/${d.id}/announcement/skip`);
      setDirty(false);
      onChanged(next);
      if (next.draft.status === "failed") {
        setError(next.draft.error ?? "Could not post to Teams.");
      } else {
        onDone?.();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const seconds =
    a.status === "pending" && a.sendAt
      ? Math.max(0, Math.ceil((a.sendAt - now) / 1000))
      : undefined;
  const tagged = a.people.filter((p) => text.includes(`@${p.name}`));
  return (
    <div className="flex flex-col gap-3">
      {seconds !== undefined && (
        <Alert variant="info">
          <TimerIcon />
          <AlertDescription>
            Sending to Teams in {seconds} s. Edit the message to pause, or
            choose an action below.
          </AlertDescription>
        </Alert>
      )}
      {a.status === "held" && d.announcement && (
        <p className="text-xs text-muted-foreground">
          Auto-send paused. Send it when ready.
        </p>
      )}
      {a.status === "sent" && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-300">
          <CheckCircle2Icon className="size-3.5" /> Posted to Teams{" "}
          {timeAgo(a.sentAt)}.
        </p>
      )}
      {a.status === "skipped" && (
        <p className="text-xs text-muted-foreground">
          Not sent. You can still send it.
        </p>
      )}
      {(error || (a.status === "failed" && a.error)) && (
        <Alert variant="destructive">
          <AlertDescription>{error ?? a.error}</AlertDescription>
        </Alert>
      )}
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        Title
        <Input
          value={title}
          onChange={(e) => edit({ title: e.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        Message
        <Textarea
          className="min-h-32 font-mono text-xs"
          value={text}
          onChange={(e) => edit({ text: e.target.value })}
        />
      </label>
      {a.people.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          Tagged:
          {a.people.map((p) => (
            <Badge
              key={p.name}
              variant={tagged.includes(p) && p.email ? "info" : "outline"}
              title={
                p.email
                  ? `${p.email}${tagged.includes(p) ? "" : " (write @" + p.name + " to tag)"}`
                  : "No Teams account found: shown as plain text"
              }
            >
              @{p.name}
              {!p.email && " (no account)"}
            </Badge>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={a.status === "sent" ? "outline" : "default"}
          disabled={!!busy}
          onClick={() =>
            (a.status !== "sent" ||
              confirm("This message was already sent. Send it again?")) &&
            void run("send")
          }
        >
          {busy === "send" ? <Spinner /> : <SendIcon />}{" "}
          {a.status === "failed"
            ? "Retry"
            : a.status === "sent"
              ? "Send again"
              : "Send now"}
        </Button>
        {a.status !== "skipped" && a.status !== "sent" && d.announcement && (
          <Button
            size="sm"
            variant="outline"
            disabled={!!busy}
            onClick={() => void run("skip")}
          >
            {busy === "skip" ? <Spinner /> : <BanIcon />} Don't send
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void navigator.clipboard.writeText(`${title}\n${text}`)
          }
        >
          <CopyIcon /> Copy
        </Button>
      </div>
    </div>
  );
}

/** Pops up anywhere in the app when a release PR is ready and its announcement is counting down. */
export function AnnouncementDialog({
  items,
  onChanged,
  navigate,
}: {
  items: Deployment[];
  onChanged: () => void;
  navigate: (p: string) => void;
}) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const d = items.find(
    (x) => x.announcement?.status === "pending" && !dismissed.has(x.id),
  );
  const [shown, setShown] = useState<string>();
  // Keep the dialog on the same deployment while the user edits (the status turns to held).
  const current =
    items.find(
      (x) =>
        x.id === shown &&
        x.announcement &&
        x.announcement.status !== "sent" &&
        x.announcement.status !== "skipped" &&
        !dismissed.has(x.id),
    ) ?? d;
  useEffect(() => {
    if (current && current.id !== shown) {
      setShown(current.id);
    }
  }, [current, shown]);
  const close = (): void => {
    if (current) {
      setDismissed(new Set(dismissed).add(current.id));
    }
  };
  return (
    <Dialog open={!!current} onOpenChange={(open) => !open && close()}>
      {current && (
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitPullRequestIcon className="size-5 text-primary" /> Release PR
              ready: announce in Teams
            </DialogTitle>
            <DialogDescription>
              {current.component} {current.releaseTag} to{" "}
              {ENV_NAME[current.env].toLowerCase()}. This message goes to the
              Teams webhook set in Settings.{" "}
              <Button
                variant="link"
                className="h-auto p-0"
                onClick={() => (
                  close(),
                  navigate(`/deployments/${current.id}`)
                )}
              >
                Open the deployment
              </Button>
            </DialogDescription>
          </DialogHeader>
          <AnnouncementEditor
            d={current}
            onChanged={onChanged}
            onDone={close}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function DeploymentDetail({
  d,
  onChanged,
}: {
  d: Deployment;
  onChanged: (d: Deployment) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const act = async (
    name: string,
    fn: () => Promise<Deployment | undefined>,
  ): Promise<void> => {
    setBusy(name);
    setError(undefined);
    try {
      const next = await fn();
      if (next) {
        onChanged(next);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const order: DeployStatus[] = [
    "queued",
    "awaiting-approval",
    "ready-to-merge",
    "merged",
    "deployed",
  ];
  const at = order.indexOf(d.status);
  const failed = d.status === "failed";
  const finished =
    d.status === "deployed" ||
    d.status === "failed" ||
    d.status === "cancelled";
  const merge = (): void => {
    const bypass = !!d.warning;
    if (bypass && d.env !== "stg") {
      setError(`${d.warning} Production needs every approval.`);
      return;
    }
    const message = bypass
      ? `${d.warning}\n\nMerge anyway, bypassing the approvals?`
      : `Merge PR ${d.pr?.id} into ${d.env}? Argo CD then rolls out ${d.releaseTag}.`;
    if (confirm(message)) {
      void act("merge", () =>
        post<Deployment>(`/api/deploy/${d.id}/merge`, { bypass }),
      );
    }
  };
  return (
    <Card>
      <CardHeader className="flex flex-col gap-2">
        <CardTitle className="flex min-w-0 items-center gap-2">
          <RocketIcon className="size-5 shrink-0 text-primary" />
          <span className="truncate">
            {d.component} {d.releaseTag} to {ENV_NAME[d.env].toLowerCase()}
          </span>
        </CardTitle>
        <div className="flex w-full flex-wrap items-center gap-2">
          <Badge variant={STATUS[d.status].variant}>
            {STATUS[d.status].label}
          </Badge>
          {d.watched && (
            <Badge
              variant="outline"
              title="Started outside Orrery; tracked from its link"
            >
              <EyeIcon /> Watched
            </Badge>
          )}
          {d.bypassed && <Badge variant="warning">approvals bypassed</Badge>}
          <span className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            disabled={!!busy || finished}
            onClick={() =>
              void act("refresh", () =>
                post<Deployment>(`/api/deploy/${d.id}/refresh`),
              )
            }
          >
            {busy === "refresh" ? <Spinner /> : <RefreshCwIcon />} Refresh
          </Button>
          {!finished && (
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busy}
              onClick={() =>
                confirm(
                  "Stop tracking this deployment? The pipeline and PR are not changed.",
                ) &&
                void act("cancel", () =>
                  post<Deployment>(`/api/deploy/${d.id}/cancel`),
                )
              }
            >
              Stop tracking
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="text-sm text-muted-foreground">
          {d.workItemId ? `#${d.workItemId} ${d.workItemTitle ?? ""} · ` : ""}
          {d.previousTag ? `${ENV_NAME[d.env]} was ${d.previousTag} · ` : ""}
          {d.taskTag ? `task tag ${d.taskTag} · ` : ""}
          {d.watched ? (
            <>
              started outside Orrery {timeAgo(d.watched.startedAt)},
              watched since {timeAgo(d.createdAt)}
            </>
          ) : (
            <>started {timeAgo(d.createdAt)}</>
          )}
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {d.error && (
          <Alert variant={failed ? "destructive" : "warning"}>
            <AlertDescription>{d.error}</AlertDescription>
          </Alert>
        )}
        <ol className="flex flex-col">
          <Step
            title="Release pipeline creates the GitOps pull request"
            done={at > 0}
            active={d.status === "queued"}
            failed={failed && at < 0 && !d.pr}
          >
            {d.runUrl && (
              <a
                href={d.runUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs"
              >
                Pipeline run {d.runId}{" "}
                <ExternalLinkIcon className="inline size-3" />
              </a>
            )}
            {d.watched?.from === "pr" && (
              <span className="text-xs text-muted-foreground">
                Started outside Orrery; watched from its pull request.
              </span>
            )}
          </Step>
          <Step
            title="Contributors approve the PR"
            done={d.approved || at >= 3}
            active={d.status === "awaiting-approval"}
          >
            {d.pr && (
              <>
                <a
                  href={d.pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs"
                >
                  PR {d.pr.id}: {d.pr.title}{" "}
                  <ExternalLinkIcon className="inline size-3" />
                </a>
                <ul className="flex flex-col gap-1">
                  {contributorRows(d.pr).map((c) => (
                    <li
                      key={c.name}
                      className="flex items-center gap-2 text-xs"
                      title={c.label}
                    >
                      {c.state === "approved" ? (
                        <CheckCircle2Icon
                          className="size-4 text-emerald-500"
                          aria-label="approved"
                        />
                      ) : c.state === "rejected" ? (
                        <CircleXIcon
                          className="size-4 text-destructive"
                          aria-label="rejected"
                        />
                      ) : (
                        <ClockIcon
                          className="size-4 text-amber-500"
                          aria-label="waiting"
                        />
                      )}
                      <span
                        className={cn(c.state === "waiting" && "font-medium")}
                      >
                        {c.name}
                      </span>
                      <span className="text-muted-foreground">{c.label}</span>
                    </li>
                  ))}
                  {contributorRows(d.pr).length === 0 && (
                    <li className="text-xs text-muted-foreground">
                      No contributors or reviewers yet (the changelog job lists
                      them).
                    </li>
                  )}
                </ul>
              </>
            )}
          </Step>
          <Step
            title="You merge the PR"
            done={at >= 3}
            active={d.status === "ready-to-merge"}
          >
            {(d.status === "awaiting-approval" ||
              d.status === "ready-to-merge") &&
              d.pr && (
                <div className="flex flex-wrap items-center gap-2">
                  {d.warning && (
                    <span className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-300">
                      <TriangleAlertIcon className="size-3.5" /> {d.warning}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant={d.warning ? "outline" : "default"}
                    disabled={!!busy || (!!d.warning && d.env !== "stg")}
                    onClick={merge}
                  >
                    {busy === "merge" ? <Spinner /> : <GitMergeIcon />}{" "}
                    {d.warning ? "Merge anyway" : "Merge"}
                  </Button>
                  <Button size="sm" variant="ghost" asChild>
                    <a
                      href={d.pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="no-underline hover:no-underline"
                    >
                      Open PR <ExternalLinkIcon />
                    </a>
                  </Button>
                </div>
              )}
          </Step>
          <Step
            title="Argo CD rolls out the new tag"
            done={d.status === "deployed"}
            active={d.status === "merged"}
            failed={failed && at < 0 && !!d.mergedAt}
          >
            {d.rollout && (
              <span className="text-xs text-muted-foreground">
                {d.rollout.method === "argocd"
                  ? "Argo CD"
                  : d.rollout.method === "datadog"
                    ? "Datadog"
                    : "No check"}
                : {d.rollout.detail} ({timeAgo(d.rollout.checkedAt)})
              </span>
            )}
            {d.argocd.map((a) => (
              <a
                key={a.service}
                href={a.url}
                target="_blank"
                rel="noreferrer"
                className="text-xs"
              >
                {a.service} in Argo CD{" "}
                <ExternalLinkIcon className="inline size-3" />
              </a>
            ))}
          </Step>
        </ol>
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">
            Teams announcement
          </h3>
          {d.watched && !d.announcement && (
            <p className="text-xs text-muted-foreground">
              Not sent automatically: whoever started this release may have
              announced it already. Send it from here if they did not.
            </p>
          )}
          <AnnouncementEditor d={d} onChanged={onChanged} />
        </section>
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">Activity</h3>
          {[...d.events].reverse().map((e, i) => (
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
              {new Date(e.at).toLocaleTimeString()} {e.text}
            </div>
          ))}
        </section>
      </CardContent>
    </Card>
  );
}

export function DeploymentsPage({
  deploymentId,
  navigate,
}: {
  deploymentId?: string;
  navigate: (p: string) => void;
}) {
  const list = useLoad<{ items: Deployment[] }>("/api/deploy");
  useEvents("deploy", (e) => {
    if (e.topic === "deploy") {
      list.reload();
    }
  });
  const items = list.data?.items ?? [];
  const selected = items.find((d) => d.id === deploymentId) ?? items[0];
  const canNotify =
    typeof Notification !== "undefined" &&
    Notification.permission === "default";
  const [dialog, setDialog] = useState<{ mode: DeployMode; url?: string }>();
  const open = (mode: DeployMode, url?: string): void =>
    setDialog({ mode, url });

  // Pasting a release link anywhere on the page (outside a field) opens it in watch mode.
  useEffect(() => {
    if (dialog) {
      return;
    }
    const onPaste = (e: ClipboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) {
        return;
      }
      const text = e.clipboardData?.getData("text")?.trim() ?? "";
      if (RELEASE_LINK.test(text)) {
        e.preventDefault();
        open("watch", text);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [dialog]);

  const actions = (
    <>
      <Button
        variant="outline"
        onClick={() => open("watch")}
        title="Track a release someone else started, from its pipeline run or pull request link"
      >
        <EyeIcon /> Watch a release
      </Button>
      <Button onClick={() => open("start")}>
        <PlusIcon /> New deployment
      </Button>
    </>
  );
  return (
    <div className="page">
      <PageHeader
        title="Deployments"
        description="Releases of GitOps components to staging and production, from the release pipeline to the rollout: started here, or watched from their link."
        actions={
          <>
            {canNotify && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  void Notification.requestPermission().then(() =>
                    list.reload(),
                  )
                }
              >
                <BellIcon /> Enable notifications
              </Button>
            )}
            {actions}
          </>
        }
      />
      {dialog && (
        <DeployDialog
          picking
          env="stg"
          mode={dialog.mode}
          watchUrl={dialog.url}
          onModeChange={(mode) => setDialog({ ...dialog, mode })}
          onClose={() => setDialog(undefined)}
          navigate={navigate}
        />
      )}
      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error}</AlertDescription>
        </Alert>
      )}
      {list.loading && !list.data && <Spinner />}
      {list.data && items.length === 0 && (
        <EmptyState
          icon={<RocketIcon />}
          title="No deployments yet"
          description="Start a release and pick the task or user story it ships, or watch one someone else started: paste its pipeline run or pull request link anywhere on this page."
          action={<div className="flex gap-2">{actions}</div>}
        />
      )}
      {items.length > 0 && (
        <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
          <Card className="h-fit gap-0 overflow-hidden py-0">
            {items.map((d) => (
              <button
                key={d.id}
                type="button"
                data-slot="deployment-row"
                className={cn(
                  "flex w-full cursor-pointer flex-col items-stretch gap-1 border-b px-4 py-3 text-left text-sm last:border-b-0 hover:bg-muted/40",
                  selected?.id === d.id && "bg-muted/60",
                )}
                onClick={() => navigate(`/deployments/${d.id}`)}
              >
                <div className="flex items-center gap-2">
                  <span className="flex-1 truncate font-medium">
                    {d.component} {d.releaseTag}
                  </span>
                  <Badge variant="outline">{d.env}</Badge>
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant={STATUS[d.status].variant}>
                    {STATUS[d.status].label}
                  </Badge>
                  {d.watched && (
                    <EyeIcon
                      className="size-3.5 shrink-0"
                      aria-label="Watched: started outside Orrery"
                    />
                  )}
                  <span className="truncate">
                    {d.workItemId ? `#${d.workItemId}` : ""}
                  </span>
                  <span className="ml-auto shrink-0">
                    {timeAgo(d.createdAt)}
                  </span>
                </div>
              </button>
            ))}
          </Card>
          {selected && (
            <DeploymentDetail d={selected} onChanged={() => list.reload()} />
          )}
        </div>
      )}
    </div>
  );
}
