import {
  EyeIcon,
  GitPullRequestIcon,
  PlusIcon,
  RocketIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { cn, itemRef } from "@/lib/utils";
import { get, post, put, timeAgo, useLoad } from "../../api";
import {
  type ComponentGroup,
  ComponentPicker,
} from "../../components/ComponentPicker";
import {
  CreatedTaskNote,
  DeployTaskOffer,
  isTask,
  NewTaskForm,
} from "../../components/DeployTask";
import { PeoplePicker } from "../../components/PeoplePicker";
import { WatchReleaseForm } from "../../components/WatchRelease";
import {
  type WorkItemGroup,
  type WorkItemHit,
  WorkItemPicker,
} from "../../components/WorkItemPicker";
import type { PersonRef, SettingsView } from "../../types";
import { Analysis, ComponentState, DeployEnv, DeployMode, Deployment, ENV_NAME, releaseWarnings } from "./shared";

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
