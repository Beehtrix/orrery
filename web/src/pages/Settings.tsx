import {
  ArrowRightLeftIcon,
  BellIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskConicalIcon,
  FolderGitIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  HistoryIcon,
  InfoIcon,
  KeyRoundIcon,
  LayoutListIcon,
  MonitorIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  RocketIcon,
  SaveIcon,
  ScrollTextIcon,
  SearchIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
  UserIcon,
  UsersIcon,
  WandSparklesIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import {
  NOTIFICATION_KINDS,
  setNotificationEnabled,
  testNotification,
  useNotificationPrefs,
} from "@/lib/notifications";
import { cn } from "@/lib/utils";
import {
  del,
  download,
  get,
  post,
  put,
  timeAgo,
  useEvents,
  useLoad,
} from "../api";
import { isDemoMode, setDemoMode } from "../demo/mode";
import {
  approvedByMe,
  ignorePrs,
  PrStatus,
  type ReviewPr,
  type ReviewWatchView,
  youFirst,
} from "../components/ReviewRequests";
import { SignIns } from "../components/SignIns";
import { AzureDevOpsAreaFields } from "../components/AreaEditor";
import { PeoplePicker } from "../components/PeoplePicker";
import {
  type GithubRepo,
  GithubRepoPicker,
} from "../components/GithubRepoPicker";
import { type ChipOption, ChipSelect } from "../components/ChipSelect";
import { ConfigShareSettings } from "../components/ConfigShare";
import {
  type SaveState,
  SaveStatus,
  SaveStatusSlot,
  useAutoSave,
  useSaveStatusSlot,
} from "@/lib/autosave";
import type {
  AcpAgentId,
  AcpAgentSettings,
  ApiConnection,
  ApiPreset,
  EngineSettings,
  McpStatus,
  RepoConfig,
  SettingsView,
  TestEnvironment,
  TrackerArea,
  TrackerKind,
  VendorPortal,
} from "../types";

/** Sent back for a stored secret to keep it; '' deletes it. */
const MASK = "********";

interface ModelsList {
  models: { id: string; name: string }[];
  defaultId?: string;
  error?: string;
}

interface TrackerFieldSpec {
  label: string;
  placeholder: string;
}

interface TrackerSpec {
  organization?: TrackerFieldSpec;
  project: TrackerFieldSpec;
  team?: TrackerFieldSpec;
  areaPath?: TrackerFieldSpec;
  stateAfterPullRequest: boolean;
  types: string;
  token: { label: string; hint: string };
}

const TRACKERS: Record<TrackerKind, TrackerSpec> = {
  "azure-devops": {
    organization: { label: "Organization", placeholder: "my-organization" },
    project: { label: "Project", placeholder: "My Project" },
    team: { label: "Team", placeholder: "My Team" },
    areaPath: { label: "Area path", placeholder: "My Project\\My Team" },
    stateAfterPullRequest: true,
    types: "User Story, Bug, Task",
    token: {
      label: "Azure DevOps personal access token",
      hint: "Optional: without it, your Azure sign-in is used (also for git).",
    },
  },
  jira: {
    organization: {
      label: "Site URL",
      placeholder: "https://acme.atlassian.net",
    },
    project: { label: "Project key", placeholder: "PROJ" },
    team: { label: "Board id (optional)", placeholder: "42" },
    stateAfterPullRequest: true,
    types: "Story, Bug, Task",
    token: {
      label: "Jira API token",
      hint: "Jira Cloud: an API token from your Atlassian account, with the account email below.",
    },
  },
  github: {
    organization: { label: "Owner", placeholder: "my-org" },
    project: { label: "Repository", placeholder: "my-repo" },
    stateAfterPullRequest: false,
    types: "bug, enhancement",
    token: {
      label: "GitHub token",
      hint: "Optional: falls back to the GitHub sign-in.",
    },
  },
  gitlab: {
    organization: { label: "GitLab URL", placeholder: "https://gitlab.com" },
    project: { label: "Project path", placeholder: "group/name" },
    stateAfterPullRequest: false,
    types: "bug, feature",
    token: {
      label: "GitLab personal access token",
      hint: "Needs the api scope.",
    },
  },
  linear: {
    project: { label: "Team key", placeholder: "ENG" },
    stateAfterPullRequest: false,
    types: "Bug, Feature",
    token: {
      label: "Linear personal API key",
      hint: "Linear settings > Security & access > Personal API keys.",
    },
  },
};

const NEW_BOARD: TrackerArea = {
  name: "My board",
  provider: "github",
  organization: "",
  project: "",
  team: "",
  areaPath: "",
  workItemTypes: [],
  stateAfterPullRequest: "",
};

/** Inputs keep trailing separators while typing; empty entries are dropped on save. */
function cleanEngine(e: EngineSettings): EngineSettings {
  const acp: EngineSettings["acp"] = {};
  for (const [id, a] of Object.entries(e.acp ?? {}) as [
    AcpAgentId,
    AcpAgentSettings | undefined,
  ][]) {
    if (a) {
      const args = (a.args ?? []).map((x) => x.trim()).filter(Boolean);
      acp[id] = {
        enabled: a.enabled,
        command: a.command?.trim() || undefined,
        args: args.length ? args : undefined,
        model: a.model?.trim() || undefined,
      };
    }
  }
  return {
    ...e,
    acp,
    apis: (e.apis ?? []).map((c) => ({
      ...c,
      id: c.id.trim(),
      name: c.name.trim(),
      endpoint: c.endpoint.trim(),
      model: c.model.trim(),
    })),
  };
}

function settingsProblem(v: SettingsView): string | undefined {
  if (
    v.areas.some(
      (a) =>
        !a.name.trim() ||
        !a.project.trim() ||
        (a.provider !== "linear" && !a.organization.trim()),
    )
  ) {
    return "every board needs a name, an organization and a project.";
  }
  if (
    v.repos.some(
      (r) =>
        (r.name.trim() || r.url.trim()) &&
        (!r.name.trim() || !/^https:\/\//i.test(r.url.trim())),
    )
  ) {
    return "every repository needs a name and an https URL.";
  }
  return undefined;
}

export function SettingsForm({
  sections = ["engine", "agents", "appearance", "ado", "repos", "git"],
  onSaved,
}: {
  sections?: string[];
  onSaved?: () => void;
}) {
  const loaded = useLoad<SettingsView>("/api/settings");
  const servers = useLoad<McpStatus[]>(
    sections.includes("ado") ? "/api/mcp" : undefined,
  );
  const [s, setS] = useState<SettingsView>();
  const [apiKeys, setApiKeys] = useState<string[]>([]);
  const [acpKeys, setAcpKeys] = useState<Record<string, string>>({});
  const [trackerTokens, setTrackerTokens] = useState<Record<string, string>>(
    {},
  );
  const [message, setMessage] = useState<string>();
  const [picking, setPicking] = useState(false);
  const reset = (v: SettingsView): void => {
    setS(v);
    setApiKeys(
      (v.engine.apis ?? []).map((c) => (v.apiKeysSet[c.id] ? MASK : "")),
    );
    setAcpKeys(
      Object.fromEntries(
        v.acpAgents.map((a) => [a.id, a.apiKeySet ? MASK : ""]),
      ),
    );
    setTrackerTokens(
      Object.fromEntries(
        v.trackers.map((t) => [t.kind, t.tokenSet ? MASK : ""]),
      ),
    );
  };
  useEffect(() => {
    if (loaded.data) {
      reset(loaded.data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded.data]);
  const autosave = useAutoSave(
    s,
    async (v) => {
      const engine = cleanEngine(v.engine);
      const sent = { apiKeys, acpKeys, trackerTokens };
      await put<SettingsView>("/api/settings", {
        ...(sections.includes("engine") && {
          engine,
          apiKeys: Object.fromEntries(
            (engine.apis ?? []).map((c, i) => [c.id, sent.apiKeys[i] ?? ""]),
          ),
          acpKeys: sent.acpKeys,
        }),
        ...(sections.includes("ado") && {
          areas: v.areas.map((a) => ({
            ...a,
            workItemTypes: a.workItemTypes.map((t) => t.trim()).filter(Boolean),
          })),
          activeArea: v.activeArea,
          trackerTokens: sent.trackerTokens,
          jiraEmail: v.jiraEmail,
          trackerServer: v.trackerServer,
        }),
        repos: v.repos.filter((r) => r.name.trim() || r.url.trim()),
        git: v.git,
        branchPrefix: v.branchPrefix,
        maxReviewCycles: v.maxReviewCycles,
        permissionLevel: v.permissionLevel,
        burndownBackground: v.burndownBackground,
      });
      // Typed secrets become the stored mask; anything typed meanwhile stays.
      const masked = (cur: string, was?: string): string =>
        cur && cur === was ? MASK : cur;
      setApiKeys((cur) => cur.map((k, i) => masked(k, sent.apiKeys[i])));
      setAcpKeys((cur) =>
        Object.fromEntries(
          Object.entries(cur).map(([id, k]) => [
            id,
            masked(k, sent.acpKeys[id]),
          ]),
        ),
      );
      setTrackerTokens((cur) =>
        Object.fromEntries(
          Object.entries(cur).map(([id, k]) => [
            id,
            masked(k, sent.trackerTokens[id]),
          ]),
        ),
      );
      window.dispatchEvent(new Event("orrery:settings-saved"));
      onSaved?.();
    },
    settingsProblem,
  );
  const inSlot = useSaveStatusSlot(autosave.state, autosave.message);
  const [openArea, setOpenArea] = useState<number>();
  if (!s) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        {!loaded.error && <Spinner />} {loaded.error ?? "Loading..."}
      </div>
    );
  }
  const setRepo = (i: number, patch: Partial<RepoConfig>): void =>
    setS({
      ...s,
      repos: s.repos.map((r, j) => (j === i ? { ...r, ...patch } : r)),
    });
  return (
    <div
      className="flex flex-col gap-6"
      onBlurCapture={(e) => {
        // Secrets are saved when their field loses focus, never half-typed.
        const input = e.target as HTMLInputElement;
        if (input.type === "password" && input.value && input.value !== MASK) {
          void autosave.flush();
        }
      }}
    >
      {!inSlot && (
        <div className="sticky top-2 z-10 -mb-4 flex justify-end">
          <SaveStatus
            state={autosave.state}
            message={autosave.message}
            className="rounded-full border bg-background/90 px-3 py-1 shadow-sm backdrop-blur"
          />
        </div>
      )}
      {sections.includes("engine") && (
        <EngineSection
          s={s}
          setS={setS}
          apiKeys={apiKeys}
          setApiKeys={setApiKeys}
          acpKeys={acpKeys}
          setAcpKeys={setAcpKeys}
        />
      )}
      {sections.includes("ado") && (
        <TrackerSection
          s={s}
          setS={setS}
          tokens={trackerTokens}
          setTokens={setTrackerTokens}
          servers={servers.data}
        />
      )}
      {sections.includes("repos") && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FolderGitIcon className="size-4 text-muted-foreground" />{" "}
              Repositories
            </CardTitle>
            <CardDescription>
              The repositories agents may clone and work on, in the data volume
              on first use. https URLs only; your GitHub or Microsoft sign-in
              authenticates.
            </CardDescription>
            <CardAction className="flex gap-2">
              <Button
                size="sm"
                onClick={() => setPicking(true)}
                disabled={picking}
              >
                <SearchIcon /> Add from GitHub
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setS({ ...s, repos: [...s.repos, { name: "", url: "" }] })
                }
              >
                <PlusIcon /> Add by URL
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {picking && (
              <GithubRepoPicker
                existing={s.repos}
                onClose={() => setPicking(false)}
                onAdd={(added) => {
                  setS({
                    ...s,
                    repos: [
                      ...s.repos.filter((r) => r.name || r.url),
                      ...added,
                    ],
                  });
                  setPicking(false);
                  setMessage(
                    `${added.length} ${added.length === 1 ? "repository" : "repositories"} added.`,
                  );
                }}
              />
            )}
            {!picking && s.repos.length === 0 && (
              <p className="py-2 text-sm text-muted-foreground">
                No repository yet. Use Add from GitHub to pick from your
                account.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Local folder for the local Implement modes:{" "}
              {s.hostWorkspace ? (
                <span className="font-mono text-foreground">
                  {s.hostWorkspace}
                </span>
              ) : (
                <span className="text-amber-600 dark:text-amber-300">
                  not mounted
                </span>
              )}
              . Change it with{" "}
              <span className="font-mono">HOST_WORKSPACE_PATH</span> in the{" "}
              <span className="font-mono">.env</span> file next to
              docker-compose.yml, then run{" "}
              <span className="font-mono">docker compose up -d</span>.
            </p>
            {s.repos.map((r, i) => (
              <div key={i} className="flex gap-2">
                <Input
                  className="w-1/4"
                  value={r.name}
                  placeholder="my-service"
                  onChange={(e) => setRepo(i, { name: e.target.value })}
                />
                <Input
                  className="flex-1 font-mono"
                  value={r.url}
                  placeholder="https://github.com/owner/repo"
                  onChange={(e) => setRepo(i, { url: e.target.value })}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Remove repository"
                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  onClick={() =>
                    setS({ ...s, repos: s.repos.filter((_, j) => j !== i) })
                  }
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      {sections.includes("agents") && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BotIcon className="size-4 text-muted-foreground" /> Agents
            </CardTitle>
            <CardDescription>
              How much the agents may do on their own.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Permissions"
              hint="Balanced asks only for critical actions: forced or foreign git push, deletes outside the working or temp folder, cluster/Azure changes, and MCP changes on stg/prd."
            >
              <NativeSelect
                value={s.permissionLevel}
                onChange={(e) =>
                  setS({
                    ...s,
                    permissionLevel: e.target
                      .value as SettingsView["permissionLevel"],
                  })
                }
              >
                <option value="strict">
                  Strict: ask for every risky command and MCP change on dev,
                  stg, prd
                </option>
                <option value="balanced">
                  Balanced: ask only for critical changes
                </option>
                <option value="autonomous">
                  Autonomous: never ask, deny critical changes
                </option>
              </NativeSelect>
            </Field>
            <Field
              label="Review and fix cycles before the pull request"
              hint="How many times a reviewer agent checks the change and a fixer applies its findings."
            >
              <Input
                type="number"
                min={0}
                max={5}
                value={s.maxReviewCycles}
                onChange={(e) =>
                  setS({ ...s, maxReviewCycles: Number(e.target.value) })
                }
              />
            </Field>
          </CardContent>
        </Card>
      )}
      {sections.includes("git") && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitBranchIcon className="size-4 text-muted-foreground" /> Commits
            </CardTitle>
            <CardDescription>
              The author of the agents' commits and the name of their branches.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Author name">
                <Input
                  value={s.git.userName}
                  onChange={(e) =>
                    setS({ ...s, git: { ...s.git, userName: e.target.value } })
                  }
                />
              </Field>
              <Field label="Author email">
                <Input
                  value={s.git.userEmail}
                  onChange={(e) =>
                    setS({ ...s, git: { ...s.git, userEmail: e.target.value } })
                  }
                />
              </Field>
              <Field
                label="Branch prefix"
                hint="Branches are named after the work item: AB#1234, or <prefix>AB#1234."
              >
                <Input
                  value={s.branchPrefix}
                  placeholder="(none) -> AB#1234, PROJ-12, issue-12"
                  onChange={(e) => setS({ ...s, branchPrefix: e.target.value })}
                />
              </Field>
            </div>
          </CardContent>
        </Card>
      )}
      {sections.includes("appearance") && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <EyeIcon className="size-4 text-muted-foreground" /> Appearance
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Label className="font-normal">
              <Switch
                checked={s.burndownBackground}
                onCheckedChange={(burndownBackground) =>
                  setS({ ...s, burndownBackground })
                }
              />{" "}
              Show the sprint burndown chart in the background (Azure DevOps
              boards)
            </Label>
          </CardContent>
        </Card>
      )}
      {message && (
        <Alert variant="info">
          <InfoIcon />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/** Model of an agent other than Copilot: free text, with the agent's list as suggestions once it is saved. */
function AgentModelInput({
  engine,
  listed,
  value,
  onChange,
}: {
  engine: string;
  listed: boolean;
  value: string;
  onChange: (v: string) => void;
}) {
  const models = useLoad<ModelsList>(
    listed ? `/api/models?engine=${encodeURIComponent(engine)}` : undefined,
  );
  const listId = `models-${engine.replace(/[^\w-]/g, "-")}`;
  return (
    <>
      <Input
        value={value}
        list={listId}
        placeholder="Agent default"
        onChange={(e) => onChange(e.target.value)}
      />
      <datalist id={listId}>
        {models.data?.models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </datalist>
    </>
  );
}

function ApiConnectionRow({
  c,
  index,
  s,
  apiKey,
  onChange,
  onKey,
  onRemove,
}: {
  c: ApiConnection;
  index: number;
  s: SettingsView;
  apiKey: string;
  onChange: (patch: Partial<ApiConnection>) => void;
  onKey: (key: string) => void;
  onRemove: () => void;
}) {
  const [models, setModels] = useState<string[]>();
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string>();
  const preset = s.apiPresets[c.preset];
  const saved = s.engines.some((e) => e.id === `api:${c.id}`);
  const listId = `api-models-${index}`;
  const list = async (): Promise<void> => {
    setListing(true);
    setListError(undefined);
    try {
      const r = await get<ModelsList>(
        `/api/models?engine=${encodeURIComponent(`api:${c.id}`)}&refresh=1`,
      );
      setModels(r.models.map((m) => m.id));
      setListError(
        r.error ??
          (r.models.length
            ? undefined
            : "The endpoint lists no models; type the model name."),
      );
    } catch (e) {
      setListError((e as Error).message);
    } finally {
      setListing(false);
    }
  };
  const choosePreset = (id: ApiPreset): void => {
    const p = s.apiPresets[id];
    onChange({
      preset: id,
      endpoint: p.endpoint,
      authHeader: p.authHeader,
      model: p.model,
      name: !c.name || c.name === preset?.label ? p.label : c.name,
    });
  };
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Name">
          <Input
            value={c.name}
            placeholder={preset?.label}
            onChange={(e) => onChange({ name: e.target.value })}
          />
        </Field>
        <Field label="Id" hint="Lowercase letters, digits and dashes.">
          <Input
            className="font-mono"
            value={c.id}
            placeholder="my-connection"
            onChange={(e) =>
              onChange({
                id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
              })
            }
          />
        </Field>
        <Field label="Provider" hint={preset?.help}>
          <NativeSelect
            value={c.preset}
            onChange={(e) => choosePreset(e.target.value as ApiPreset)}
          >
            {(
              Object.entries(s.apiPresets) as [
                ApiPreset,
                SettingsView["apiPresets"][ApiPreset],
              ][]
            ).map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Chat completions URL" className="sm:col-span-2">
          <Input
            className="font-mono"
            value={c.endpoint}
            placeholder={preset?.endpoint || "https://host/v1/chat/completions"}
            onChange={(e) => onChange({ endpoint: e.target.value })}
          />
        </Field>
        <Field label="Auth header">
          <NativeSelect
            value={c.authHeader}
            onChange={(e) =>
              onChange({
                authHeader: e.target.value as ApiConnection["authHeader"],
              })
            }
          >
            <option value="bearer">Authorization: Bearer</option>
            <option value="api-key">api-key (Azure)</option>
            <option value="none">None</option>
          </NativeSelect>
        </Field>
        <Field
          label="Model"
          hint={
            listError ??
            (saved ? undefined : "Save the connection to list its models.")
          }
          className="sm:col-span-2"
        >
          <div className="flex gap-2">
            <Input
              className="flex-1"
              value={c.model}
              list={listId}
              placeholder={preset?.model || "model name"}
              onChange={(e) => onChange({ model: e.target.value })}
            />
            <Button
              variant="outline"
              disabled={!saved || listing}
              onClick={() => void list()}
            >
              {listing ? <Spinner /> : <RefreshCwIcon />} List models
            </Button>
          </div>
          <datalist id={listId}>
            {models?.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </Field>
        <Field
          label="API key"
          hint={
            s.apiKeysSet[c.id]
              ? "A key is stored. Clear the field to delete it."
              : "No key stored."
          }
        >
          <Input
            type="password"
            autoComplete="new-password"
            value={apiKey}
            disabled={c.authHeader === "none"}
            onChange={(e) => onKey(e.target.value)}
          />
        </Field>
      </div>
      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          onClick={onRemove}
        >
          <Trash2Icon /> Remove
        </Button>
      </div>
    </div>
  );
}

function EngineSection({
  s,
  setS,
  apiKeys,
  setApiKeys,
  acpKeys,
  setAcpKeys,
}: {
  s: SettingsView;
  setS: (s: SettingsView) => void;
  apiKeys: string[];
  setApiKeys: (keys: string[]) => void;
  acpKeys: Record<string, string>;
  setAcpKeys: (keys: Record<string, string>) => void;
}) {
  const copilotModels = useLoad<ModelsList>("/api/models?engine=copilot");
  const engine = s.engine;
  const apis = engine.apis ?? [];
  const setEngine = (patch: Partial<EngineSettings>): void =>
    setS({ ...s, engine: { ...engine, ...patch } });
  const agent = (id: AcpAgentId): AcpAgentSettings => engine.acp?.[id] ?? {};
  const enabled = (id: AcpAgentId): boolean =>
    id === "copilot" || !!engine.acp?.[id]?.enabled;
  const setAgent = (id: AcpAgentId, patch: Partial<AcpAgentSettings>): void =>
    setEngine({ acp: { ...engine.acp, [id]: { ...agent(id), ...patch } } });
  const toggle = (id: AcpAgentId, on: boolean): void =>
    setEngine({
      acp: { ...engine.acp, [id]: { ...agent(id), enabled: on } },
      default: !on && engine.default === id ? "copilot" : engine.default,
      coder: !on && engine.coder === id ? undefined : engine.coder,
    });
  const agents = s.acpAgents.filter((a) => enabled(a.id));
  const label = (id: string): string =>
    s.engines.find((e) => e.id === id)?.label ?? id;
  const choices = [
    ...agents.map((a) => ({ id: a.id as string, label: a.label })),
    ...apis
      .filter((c) => c.id)
      .map((c) => ({ id: `api:${c.id}`, label: c.name || c.id })),
  ];
  const setApi = (i: number, patch: Partial<ApiConnection>): void => {
    const old = apis[i];
    const renamed =
      patch.id !== undefined && engine.default === `api:${old.id}`;
    setEngine({
      apis: apis.map((c, j) => (j === i ? { ...c, ...patch } : c)),
      default: renamed ? `api:${patch.id}` : engine.default,
    });
  };
  const addApi = (): void => {
    const p = s.apiPresets.openai;
    let id = "openai";
    for (let n = 2; apis.some((c) => c.id === id); n++) {
      id = `openai-${n}`;
    }
    setEngine({
      apis: [
        ...apis,
        {
          id,
          name: p.label,
          preset: "openai",
          endpoint: p.endpoint,
          model: p.model,
          authHeader: p.authHeader,
        },
      ],
    });
    setApiKeys([...apiKeys, ""]);
  };
  const removeApi = (i: number): void => {
    setEngine({
      apis: apis.filter((_, j) => j !== i),
      default:
        engine.default === `api:${apis[i].id}` ? "copilot" : engine.default,
    });
    setApiKeys(apiKeys.filter((_, j) => j !== i));
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CpuIcon className="size-4 text-muted-foreground" /> Engines
        </CardTitle>
        <CardDescription>
          Coding agents (over the Agent Client Protocol) and OpenAI-compatible
          API connections.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Default engine"
            hint="Used by chat and investigations unless you pick another one."
          >
            <NativeSelect
              value={engine.default}
              onChange={(e) => setEngine({ default: e.target.value })}
            >
              {!choices.some((c) => c.id === engine.default) && (
                <option value={engine.default}>{label(engine.default)}</option>
              )}
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            label="Coding agent"
            hint="Implement, review, test and tasking runs need a shell and the repository files, so they run on an agent, never on an API connection."
          >
            <NativeSelect
              value={engine.coder ?? ""}
              onChange={(e) =>
                setEngine({
                  coder: (e.target.value || undefined) as
                    AcpAgentId | undefined,
                })
              }
            >
              <option value="">
                Default engine when it is an agent, else Copilot
              </option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
        </div>
        <div className="text-sm font-medium">Agents</div>
        {s.acpAgents.map((a) => (
          <div key={a.id} className="flex flex-col gap-4 rounded-lg border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="cursor-pointer font-normal">
                <Switch
                  checked={enabled(a.id)}
                  disabled={a.id === "copilot"}
                  onCheckedChange={(on) => toggle(a.id, on)}
                />
                <span className="font-medium">{a.label}</span>
                {a.id === "copilot" && (
                  <span className="text-xs text-muted-foreground">
                    always on, uses your GitHub sign-in
                  </span>
                )}
              </Label>
              <a
                href={a.docs}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                Docs <ExternalLinkIcon className="size-3" />
              </a>
            </div>
            {enabled(a.id) && (
              <div className="grid gap-4 sm:grid-cols-2">
                {a.id === "copilot" ? (
                  <Field
                    label="Model (fallback)"
                    hint="Used when no model was picked yet. Implement and Investigate remember your last choice."
                  >
                    <NativeSelect
                      value={engine.copilotModel ?? ""}
                      onChange={(e) =>
                        setEngine({ copilotModel: e.target.value || undefined })
                      }
                    >
                      <option value="">
                        Copilot default
                        {copilotModels.data?.defaultId
                          ? ` (${copilotModels.data.defaultId})`
                          : ""}
                      </option>
                      {engine.copilotModel &&
                        !copilotModels.data?.models.some(
                          (m) => m.id === engine.copilotModel,
                        ) && (
                          <option value={engine.copilotModel}>
                            {engine.copilotModel}
                          </option>
                        )}
                      {copilotModels.data?.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                ) : (
                  <Field label="Model (optional)">
                    <AgentModelInput
                      engine={a.id}
                      listed={s.engines.some((e) => e.id === a.id)}
                      value={agent(a.id).model ?? ""}
                      onChange={(model) => setAgent(a.id, { model })}
                    />
                  </Field>
                )}
                {a.apiKeyEnv.length > 0 && (
                  <Field
                    label="API key (optional)"
                    hint={`${a.apiKeySet ? "A key is stored. " : ""}Passed as ${a.apiKeyEnv.join(" / ")}. Signing in with the agent's own CLI login also works.`}
                  >
                    <Input
                      type="password"
                      autoComplete="new-password"
                      value={acpKeys[a.id] ?? ""}
                      placeholder={a.apiKeySet ? "Stored" : "Not set"}
                      onChange={(e) =>
                        setAcpKeys({ ...acpKeys, [a.id]: e.target.value })
                      }
                    />
                  </Field>
                )}
                <Field
                  label={a.id === "custom" ? "Command" : "Command (optional)"}
                  hint={
                    a.id === "custom"
                      ? "Starts an agent that speaks ACP over stdio."
                      : "Overrides the default command, for example a local install path."
                  }
                >
                  <Input
                    className="font-mono"
                    value={agent(a.id).command ?? ""}
                    placeholder={a.id === "custom" ? "my-agent" : "default"}
                    onChange={(e) =>
                      setAgent(a.id, { command: e.target.value })
                    }
                  />
                </Field>
                <Field label="Arguments (optional)" hint="Space-separated.">
                  <Input
                    className="font-mono"
                    value={(agent(a.id).args ?? []).join(" ")}
                    placeholder="--acp"
                    onChange={(e) =>
                      setAgent(a.id, { args: e.target.value.split(" ") })
                    }
                  />
                </Field>
              </div>
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-col gap-1">
            <div className="text-sm font-medium">API connections</div>
            <p className="text-xs text-muted-foreground">
              OpenAI-compatible chat completions with tool calling: Azure AI
              Foundry, OpenAI, Anthropic, Ollama, GitHub Models, OpenRouter, LM
              Studio or any other endpoint.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={addApi}>
            <PlusIcon /> Add connection
          </Button>
        </div>
        {apis.map((c, i) => (
          <ApiConnectionRow
            key={i}
            c={c}
            index={i}
            s={s}
            apiKey={apiKeys[i] ?? ""}
            onChange={(patch) => setApi(i, patch)}
            onKey={(key) =>
              setApiKeys(apiKeys.map((k, j) => (j === i ? key : k)))
            }
            onRemove={() => removeApi(i)}
          />
        ))}
      </CardContent>
    </Card>
  );
}

function TrackerSection({
  s,
  setS,
  tokens,
  setTokens,
  servers,
}: {
  s: SettingsView;
  setS: (s: SettingsView) => void;
  tokens: Record<string, string>;
  setTokens: (tokens: Record<string, string>) => void;
  servers?: McpStatus[];
}) {
  const setArea = (i: number, patch: Partial<TrackerArea>): void =>
    setS({
      ...s,
      areas: s.areas.map((a, j) => (j === i ? { ...a, ...patch } : a)),
    });
  const used = s.trackers.filter((t) =>
    s.areas.some((a) => a.provider === t.kind),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <LayoutListIcon className="size-4 text-muted-foreground" /> Work
          tracking
        </CardTitle>
        <CardDescription>
          The boards whose sprints and backlogs you work on:{" "}
          {s.trackers.map((t) => t.label).join(", ")}.
        </CardDescription>
        <CardAction>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setS({ ...s, areas: [...s.areas, { ...NEW_BOARD }] })
            }
          >
            <PlusIcon /> Add board
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {s.areas.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No board yet. Add one to see its work items.
          </p>
        )}
        {s.areas.map((a, i) => {
          const spec = TRACKERS[a.provider] ?? TRACKERS["azure-devops"];
          return (
            <div key={i} className="flex flex-col gap-4 rounded-lg border p-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Name">
                  <Input
                    value={a.name}
                    onChange={(e) => setArea(i, { name: e.target.value })}
                  />
                </Field>
                <Field label="Tracker">
                  <NativeSelect
                    value={a.provider}
                    onChange={(e) => {
                      const provider = e.target.value as TrackerKind;
                      setArea(i, {
                        provider,
                        organization:
                          provider === "gitlab" ? "https://gitlab.com" : "",
                        project: "",
                        team: "",
                        areaPath: "",
                        stateAfterPullRequest: "",
                      });
                    }}
                  >
                    {s.trackers.map((t) => (
                      <option key={t.kind} value={t.kind}>
                        {t.label}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
                {a.provider !== "azure-devops" && (
                  <>
                    {spec.organization && (
                      <Field label={spec.organization.label}>
                        <Input
                          value={a.organization}
                          placeholder={spec.organization.placeholder}
                          onChange={(e) =>
                            setArea(i, { organization: e.target.value })
                          }
                        />
                      </Field>
                    )}
                    <Field label={spec.project.label}>
                      <Input
                        value={a.project}
                        placeholder={spec.project.placeholder}
                        onChange={(e) =>
                          setArea(i, { project: e.target.value })
                        }
                      />
                    </Field>
                    {spec.team && (
                      <Field label={spec.team.label}>
                        <Input
                          value={a.team}
                          placeholder={spec.team.placeholder}
                          onChange={(e) => setArea(i, { team: e.target.value })}
                        />
                      </Field>
                    )}
                    {spec.areaPath && (
                      <Field label={spec.areaPath.label}>
                        <Input
                          value={a.areaPath}
                          placeholder={spec.areaPath.placeholder}
                          onChange={(e) =>
                            setArea(i, { areaPath: e.target.value })
                          }
                        />
                      </Field>
                    )}
                    {spec.stateAfterPullRequest && (
                      <Field label="State after pull request">
                        <Input
                          value={a.stateAfterPullRequest}
                          placeholder="In Review"
                          onChange={(e) =>
                            setArea(i, {
                              stateAfterPullRequest: e.target.value,
                            })
                          }
                        />
                      </Field>
                    )}
                  </>
                )}
              </div>
              {a.provider === "azure-devops" ? (
                <AzureDevOpsAreaFields
                  area={a}
                  onChange={(patch) => setArea(i, patch)}
                />
              ) : (
                <Field
                  label="Work item types"
                  hint="Comma-separated; filters the backlog. Empty keeps every type."
                >
                  <Input
                    value={a.workItemTypes.join(", ")}
                    placeholder={spec.types}
                    onChange={(e) =>
                      setArea(i, {
                        workItemTypes: e.target.value
                          .split(",")
                          .map((t) => t.trim()),
                      })
                    }
                  />
                </Field>
              )}
              <Field
                label="Production sign-off (PO/FA)"
                hint="Tagged in every production release announcement of this board so they can approve it."
              >
                <PeoplePicker
                  board={a}
                  value={a.signOff ?? []}
                  onChange={(signOff) => setArea(i, { signOff })}
                />
              </Field>
              <div className="flex items-center justify-between gap-2">
                <Label className="cursor-pointer font-normal">
                  <Checkbox
                    checked={s.activeArea === a.name}
                    onCheckedChange={(v) =>
                      v === true && setS({ ...s, activeArea: a.name })
                    }
                  />{" "}
                  Default board
                </Label>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  onClick={() =>
                    setS({ ...s, areas: s.areas.filter((_, j) => j !== i) })
                  }
                >
                  <Trash2Icon /> Remove
                </Button>
              </div>
            </div>
          );
        })}
        {used.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {used.map((t) => (
              <Field
                key={t.kind}
                label={TRACKERS[t.kind].token.label}
                hint={`${t.tokenSet ? "A token is stored. " : ""}${TRACKERS[t.kind].token.hint}`}
              >
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={tokens[t.kind] ?? ""}
                  placeholder={t.tokenSet ? "Stored" : "Not set"}
                  onChange={(e) =>
                    setTokens({ ...tokens, [t.kind]: e.target.value })
                  }
                />
              </Field>
            ))}
            {used.some((t) => t.kind === "jira") && (
              <Field
                label="Jira account email"
                hint="Empty: the Jira token is a Jira Data Center personal access token."
              >
                <Input
                  type="email"
                  value={s.jiraEmail}
                  placeholder="you@example.com"
                  onChange={(e) => setS({ ...s, jiraEmail: e.target.value })}
                />
              </Field>
            )}
          </div>
        )}
        <Field
          label="Tracker MCP server for agents"
          hint="The MCP server agents use to read and update work items. Empty picks one automatically."
          className="sm:max-w-md"
        >
          <NativeSelect
            value={s.trackerServer ?? ""}
            onChange={(e) =>
              setS({ ...s, trackerServer: e.target.value || null })
            }
          >
            <option value="">Automatic</option>
            {s.trackerServer &&
              !servers?.some((m) => m.name === s.trackerServer) && (
                <option value={s.trackerServer}>{s.trackerServer}</option>
              )}
            {servers?.map((m) => (
              <option key={m.name} value={m.name}>
                {m.title && m.title !== m.name
                  ? `${m.title} (${m.name})`
                  : m.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </CardContent>
    </Card>
  );
}
interface SettingsSection {
  id: string;
  /** Former ids, so old links still open the section. */
  aliases?: string[];
  label: string;
  icon: ReactNode;
  description: string;
  render: () => ReactNode;
}

const SETTINGS_GROUPS: { group: string; sections: SettingsSection[] }[] = [
  {
    group: "Workspace",
    sections: [
      {
        id: "general",
        label: "General",
        icon: <SlidersHorizontalIcon />,
        description:
          "The AI engine and model, how much agents may do on their own, and the look of the app.",
        render: () => (
          <SettingsForm sections={["engine", "agents", "appearance"]} />
        ),
      },
      {
        id: "accounts",
        label: "Accounts",
        icon: <KeyRoundIcon />,
        description:
          "The identities the app signs in with, reused by every agent and MCP server. Servers with their own browser sign-in (Atlassian, Datadog...) sign in from MCP servers.",
        render: () => <SignIns />,
      },
      {
        id: "work-tracking",
        aliases: ["azure-devops", "ado"],
        label: "Work tracking",
        icon: <LayoutListIcon />,
        description:
          "The boards whose sprint you work on, and how agents reach your work tracker.",
        render: () => <SettingsForm sections={["ado"]} />,
      },
      {
        id: "repositories",
        label: "Repositories",
        icon: <FolderGitIcon />,
        description:
          "What agents may work on, and how their commits and branches are named.",
        render: () => <SettingsForm sections={["repos", "git"]} />,
      },
      {
        id: "share",
        label: "Export & import",
        icon: <ArrowRightLeftIcon />,
        description:
          "Share your configuration with teammates, or move it to another machine. Every imported item is checked before it is saved.",
        render: () => <ConfigShareSettings />,
      },
    ],
  },
  {
    group: "Workflows",
    sections: [
      {
        id: "deployments",
        label: "Deployments",
        icon: <RocketIcon />,
        description:
          "How releases are verified after the merge, and announced in Teams.",
        render: () => <DeploySettings />,
      },
      {
        id: "portals",
        label: "Test portals",
        icon: <GlobeIcon />,
        description:
          "Vendor portals the tester signs in to, to confirm each result in the vendor UI.",
        render: () => <PortalSettings />,
      },
      {
        id: "reviews",
        label: "Team pull requests",
        icon: <GitPullRequestIcon />,
        description:
          "Pull requests of your teammates to review, listed in the Sessions panel and notified.",
        render: () => <ReviewWatchSettings />,
      },
    ],
  },
  {
    group: "This browser",
    sections: [
      {
        id: "notifications",
        label: "Notifications",
        icon: <BellIcon />,
        description:
          "Which events show a browser notification. Not shown when you are already on the page it is about.",
        render: () => <NotificationSettings />,
      },
      {
        id: "demo",
        aliases: ["advanced"],
        label: "Demo mode",
        icon: <FlaskConicalIcon />,
        description:
          "Present the app with a fictitious team, simulated data and agents, without accounts, VPN or real data.",
        render: () => <DemoModeSettings />,
      },
    ],
  },
];

const ALL_SECTIONS = SETTINGS_GROUPS.flatMap((g) => g.sections);

export function SettingsPage({ section }: { section?: string }) {
  const current =
    ALL_SECTIONS.find(
      (s) => s.id === section || (section && s.aliases?.includes(section)),
    ) ?? ALL_SECTIONS[0];
  const [save, setSave] = useState<{ state: SaveState; message?: string }>();
  useEffect(() => setSave(undefined), [current.id]);
  return (
    <div className="page @container">
      <PageHeader
        title="Settings"
        actions={
          <Button variant="outline" size="sm" asChild>
            <a href="#/setup" className="no-underline hover:no-underline">
              <WandSparklesIcon /> Setup wizard
            </a>
          </Button>
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 @3xl:grid-cols-[13rem_minmax(0,1fr)] @3xl:gap-10">
        <nav
          aria-label="Settings sections"
          className="@3xl:sticky @3xl:top-4 @3xl:self-start"
        >
          <div className="flex gap-1 overflow-x-auto pb-1 @3xl:flex-col @3xl:gap-4 @3xl:overflow-visible @3xl:pb-0">
            {SETTINGS_GROUPS.map((g) => (
              <div
                key={g.group}
                className="flex gap-1 @3xl:flex-col @3xl:gap-0.5"
              >
                <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase @3xl:block">
                  {g.group}
                </div>
                {g.sections.map((s) => (
                  <a
                    key={s.id}
                    href={`#/settings/${s.id}`}
                    aria-current={s.id === current.id ? "page" : undefined}
                    className={cn(
                      "flex h-8 shrink-0 items-center gap-2.5 rounded-md px-2 text-sm whitespace-nowrap text-foreground no-underline transition-colors hover:bg-accent hover:no-underline [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
                      s.id === current.id &&
                        "bg-accent font-medium [&>svg]:text-primary",
                    )}
                  >
                    {s.icon}
                    {s.label}
                  </a>
                ))}
              </div>
            ))}
          </div>
        </nav>
        <section
          aria-labelledby="settings-section-title"
          className="flex min-w-0 flex-col gap-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b pb-4">
            <div className="flex min-w-0 flex-col gap-1">
              <h2 id="settings-section-title" className="text-lg font-semibold">
                {current.label}
              </h2>
              <p className="max-w-2xl text-sm text-muted-foreground">
                {current.description}
              </p>
            </div>
            {save && (
              <SaveStatus
                state={save.state}
                message={save.message}
                className="pt-1"
              />
            )}
          </div>
          <SaveStatusSlot.Provider value={setSave}>
            <div key={current.id} className="flex flex-col gap-6">
              {current.render()}
            </div>
          </SaveStatusSlot.Provider>
        </section>
      </div>
    </div>
  );
}

const DEMO_FACTS: { icon: ReactNode; text: string }[] = [
  {
    icon: <SparklesIcon />,
    text: "Every page shows simulated data, and agents run scripted investigations, implementations, tests and releases.",
  },
  {
    icon: <ShieldCheckIcon />,
    text: "Nothing leaves the browser: no MCP server, Azure DevOps, GitHub or database is called, and your data stays untouched.",
  },
  {
    icon: <MonitorIcon />,
    text: "Only this browser switches. A banner marks the demo, with a feature tour and Exit demo.",
  },
];

function DemoModeSettings() {
  const demo = isDemoMode();
  return (
    <Card className={cn(demo && "border-violet-500/40")}>
      <CardContent className="flex flex-col gap-5">
        <label className="flex cursor-pointer items-center justify-between gap-6">
          <span className="flex flex-col gap-0.5">
            <span className="flex items-center gap-2 text-sm font-medium">
              Use demo mode {demo && <Badge variant="info">on</Badge>}
            </span>
            <span className="text-xs text-muted-foreground">
              {demo
                ? "Turning it off reloads the app with your real data."
                : "Turning it on reloads the app on the Chat page."}
            </span>
          </span>
          <Switch
            aria-label="Demo mode"
            checked={demo}
            onCheckedChange={(on) => setDemoMode(on)}
          />
        </label>
        <ul className="flex flex-col gap-2.5 border-t pt-4">
          {DEMO_FACTS.map((f) => (
            <li
              key={f.text}
              className="flex items-start gap-2.5 text-sm text-muted-foreground [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-violet-500"
            >
              {f.icon}
              {f.text}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

const TEAM_ID = /^[\w.-]+\/[\w.-]+$/;
const GITHUB_LOGIN = /^@?[\w-]+$/;

/** Members of each team, as login -> teams, for the author picker. */
function useTeamMembers(teams: string[]): {
  members?: Map<string, string[]>;
  loading: boolean;
  error?: string;
} {
  const [state, setState] = useState<{
    key: string;
    members?: Map<string, string[]>;
    error?: string;
  }>({ key: "" });
  const key = [...teams].sort().join(",");
  useEffect(() => {
    if (!key) {
      setState({ key, members: new Map() });
      return;
    }
    let stale = false;
    void Promise.all(
      key
        .split(",")
        .map(
          async (t) =>
            [
              t,
              await get<string[]>(
                `/api/reviews/members?teams=${encodeURIComponent(t)}`,
              ).catch(() => [] as string[]),
            ] as const,
        ),
    )
      .then((lists) => {
        const members = new Map<string, string[]>();
        for (const [team, logins] of lists) {
          for (const login of logins) {
            members.set(login, [...(members.get(login) ?? []), team]);
          }
        }
        if (!stale) {
          setState({ key, members });
        }
      })
      .catch((e: Error) => !stale && setState({ key, error: e.message }));
    return () => {
      stale = true;
    };
  }, [key]);

  return {
    members: state.key === key ? state.members : undefined,
    loading: state.key !== key,
    error: state.error,
  };
}

function ReviewWatchSettings() {
  const view = useLoad<ReviewWatchView>("/api/reviews");
  const orgTeams = useLoad<
    { id: string; name: string; mine: boolean; description?: string }[]
  >("/api/reviews/org-teams");
  const githubRepos = useLoad<GithubRepo[]>("/api/github/repos");
  useEvents("reviews", () => view.reload());
  const [c, setC] = useState<ReviewWatchView["config"]>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (view.data && !c) {
      setC(view.data.config);
    }
  }, [view.data, c]);
  const teamMembers = useTeamMembers(c?.teams ?? []);
  const autosave = useAutoSave(c, async (v) =>
    view.setData(await put<ReviewWatchView>("/api/reviews/config", v)),
  );
  const inSlot = useSaveStatusSlot(autosave.state, autosave.message);
  const teamOptions = useMemo<ChipOption[]>(
    () =>
      (orgTeams.data ?? []).map((t) => ({
        value: t.id,
        label: t.name,
        hint:
          [t.mine ? "Your team" : "", t.description ?? ""]
            .filter(Boolean)
            .join(" · ") || undefined,
        preferred: t.mine,
      })),
    [orgTeams.data],
  );
  const authorOptions = useMemo<ChipOption[]>(
    () =>
      [...(teamMembers.members ?? new Map<string, string[]>())]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([login, teams]) => ({ value: login, hint: teams.join(", ") })),
    [teamMembers.members],
  );
  const repoOptions = useMemo<ChipOption[]>(() => {
    const orgs = new Set(
      (c?.teams ?? []).map((t) => t.split("/")[0].toLowerCase()),
    );
    return (githubRepos.data ?? [])
      .filter((r) => !r.archived)
      .map((r) => ({
        value: r.fullName,
        hint: r.description,
        preferred: orgs.has(r.owner.toLowerCase()),
      }));
  }, [githubRepos.data, c?.teams]);
  if (!c) {
    return view.error ? (
      <Alert variant="destructive">
        <AlertDescription>{view.error}</AlertDescription>
      </Alert>
    ) : null;
  }
  const d = view.data;
  const teams = c.teams;
  const act = async (fn: () => Promise<void>, done?: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await fn();
      setMessage(done);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const fillMembers = (): void => {
    const all = [...(teamMembers.members?.keys() ?? [])].filter(
      (l) => l.toLowerCase() !== d?.me?.toLowerCase(),
    );
    setC({ ...c, authors: [...new Set([...c.authors, ...all])] });
    setMessage("Every team member added. Remove the ones you do not want.");
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <EyeIcon className="size-4 text-muted-foreground" /> What to watch
        </CardTitle>
        <CardDescription>
          Every minute, looks for the open pull requests of the authors below in
          the organizations of the teams (or only in the whitelisted
          repositories), whoever the reviewers are. Pull requests already open
          when you change the filters are listed but not notified. Your own pull
          requests are skipped{d?.me ? ` (${d.me})` : ""}.
        </CardDescription>
        <CardAction className="flex items-center gap-3">
          {!inSlot && (
            <SaveStatus state={autosave.state} message={autosave.message} />
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !d?.config.enabled || !d.config.teams.length}
            onClick={() =>
              void act(async () =>
                view.setData(await post<ReviewWatchView>("/api/reviews/check")),
              )
            }
          >
            <RefreshCwIcon /> Check now
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={c.enabled}
            onCheckedChange={(enabled) => setC({ ...c, enabled })}
          />{" "}
          Watch team pull requests
        </label>
        <Field
          label="Teams"
          hint="Search the teams of your GitHub organizations; yours come first. Their organizations scope the search."
        >
          <ChipSelect
            label="teams"
            icon={<UsersIcon />}
            value={c.teams}
            onChange={(teams) => setC({ ...c, teams })}
            options={teamOptions}
            loading={orgTeams.loading}
            error={orgTeams.error}
            placeholder="Search teams by name or org/team-slug"
            custom={(t) => (TEAM_ID.test(t) ? t : undefined)}
            customHint="Type org/team-slug and press Enter."
          />
        </Field>
        <Field
          label="Authors"
          hint="Members of the teams above. Empty: every member of the teams."
        >
          <div className="flex gap-2">
            <ChipSelect
              label="authors"
              icon={<UserIcon />}
              value={c.authors}
              onChange={(authors) => setC({ ...c, authors })}
              options={authorOptions}
              loading={teams.length > 0 && teamMembers.loading}
              error={teamMembers.error}
              placeholder={
                teams.length
                  ? "Search team members"
                  : "Pick a team first, or type a GitHub login"
              }
              custom={(t) =>
                GITHUB_LOGIN.test(t) ? t.replace(/^@/, "") : undefined
              }
              customHint="Type a GitHub login and press Enter."
            />
            <Button
              variant="outline"
              disabled={
                busy || !authorOptions.some((o) => !c.authors.includes(o.value))
              }
              onClick={fillMembers}
            >
              <UsersIcon /> Add all members
            </Button>
          </div>
        </Field>
        <Field
          label="Repositories"
          hint="Whitelist: when set, every other repository is ignored. Empty: every repository of the teams' organizations."
        >
          <ChipSelect
            label="repositories"
            icon={<FolderGitIcon />}
            value={c.repos}
            onChange={(repos) => setC({ ...c, repos })}
            options={repoOptions}
            loading={githubRepos.loading}
            error={githubRepos.error}
            placeholder="All repositories; search to whitelist some"
            custom={(t) => {
              const r = t
                .replace(/^https:\/\/github\.com\//i, "")
                .replace(/\.git$/, "");
              return TEAM_ID.test(r) ? r : undefined;
            }}
            customHint="Type owner/repo and press Enter."
          />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={c.includeDrafts}
            onCheckedChange={(v) => setC({ ...c, includeDrafts: v === true })}
          />{" "}
          Include draft pull requests
        </label>
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={c.notify}
              onCheckedChange={(notify) => setC({ ...c, notify })}
            />{" "}
            Browser notification for each new one
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={c.panel}
              onCheckedChange={(panel) => setC({ ...c, panel })}
            />{" "}
            List them at the bottom of the Sessions panel, with a Review button
          </label>
        </div>
        {(error || d?.lastError) && (
          <Alert variant="destructive">
            <AlertDescription className="whitespace-pre-wrap">
              {error ?? d?.lastError}
            </AlertDescription>
          </Alert>
        )}
        {message && (
          <span className="text-xs text-muted-foreground">{message}</span>
        )}
        {d?.config.enabled && d.config.teams.length > 0 && (
          <details className="group/prs rounded-lg border">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm select-none hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-open/prs:rotate-90" />
              <span className="font-medium">
                Open pull requests ({d.prs.length})
              </span>
              {d.ignored.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {d.ignored.length} ignored
                </span>
              )}
              <span className="flex-1" />
              {d.lastCheckAt && (
                <span className="text-xs text-muted-foreground">
                  checked {timeAgo(d.lastCheckAt)}
                </span>
              )}
            </summary>
            <div className="flex flex-col gap-2 border-t p-3">
              {d.prs.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing open.</p>
              ) : (
                <ReviewPrTable
                  prs={d.prs}
                  me={d.me}
                  action={(p) => (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      title="Hide it from the lists and notifications"
                      onClick={() =>
                        void act(async () =>
                          view.setData(await ignorePrs([p.url])),
                        )
                      }
                    >
                      <EyeOffIcon /> Ignore
                    </Button>
                  )}
                />
              )}
              {d.ignored.length > 0 && (
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground select-none">
                    <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />{" "}
                    Ignored ({d.ignored.length})
                  </summary>
                  <ReviewPrTable
                    prs={d.ignored}
                    me={d.me}
                    action={(p) => (
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void act(async () =>
                            view.setData(await ignorePrs([p.url], false)),
                          )
                        }
                      >
                        <EyeIcon /> Restore
                      </Button>
                    )}
                  />
                </details>
              )}
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

function ReviewPrTable({
  prs,
  me,
  action,
}: {
  prs: ReviewPr[];
  me?: string;
  action: (p: ReviewPr) => ReactNode;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Pull request</TableHead>
          <TableHead>Author</TableHead>
          <TableHead>Team</TableHead>
          <TableHead>Opened</TableHead>
          <TableHead>Status</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {prs.map((p) => (
          <TableRow key={p.url}>
            <TableCell>
              <a
                href={p.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1"
              >
                <span className="font-mono text-xs text-muted-foreground">
                  {p.repo}
                </span>{" "}
                #{p.number} {p.title} <ExternalLinkIcon className="size-3" />
              </a>
              {p.draft && (
                <Badge variant="secondary" className="ml-2">
                  draft
                </Badge>
              )}
              {p.approvedBy.length > 0 && (
                <Badge
                  variant={approvedByMe(p, me) ? "success" : "outline"}
                  className="ml-2"
                >
                  <CheckIcon /> approved by{" "}
                  {youFirst(p.approvedBy, me).join(", ")}
                </Badge>
              )}
              {p.previouslyApprovedBy.length > 0 && (
                <Badge
                  variant="outline"
                  className="ml-2 text-muted-foreground"
                  title="New commits since"
                >
                  <HistoryIcon /> previously approved by{" "}
                  {youFirst(p.previouslyApprovedBy, me).join(", ")}
                </Badge>
              )}
            </TableCell>
            <TableCell className="font-mono text-xs">{p.author}</TableCell>
            <TableCell className="font-mono text-xs">
              {p.teams.join(", ")}
            </TableCell>
            <TableCell className="text-xs text-muted-foreground">
              {timeAgo(Date.parse(p.createdAt))}
            </TableCell>
            <TableCell>
              <PrStatus p={p} />
            </TableCell>
            <TableCell className="text-right">{action(p)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function NotificationSettings() {
  const prefs = useNotificationPrefs();
  const supported = typeof Notification !== "undefined";
  const [permission, setPermission] = useState(
    supported ? Notification.permission : "denied",
  );
  const [testResult, setTestResult] = useState<string>();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BellIcon className="size-4 text-muted-foreground" /> Browser
          notifications
        </CardTitle>
        <CardAction className="flex gap-2">
          {permission === "default" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void Notification.requestPermission().then(setPermission)
              }
            >
              <BellIcon /> Allow notifications
            </Button>
          )}
          {supported && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void testNotification().then(setTestResult)}
            >
              Send a test
            </Button>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {permission === "denied" && (
          <Alert variant="destructive">
            <AlertDescription>
              {supported
                ? "Notifications are blocked for this site. Allow them in the browser site settings."
                : "This browser does not support notifications."}
            </AlertDescription>
          </Alert>
        )}
        {testResult && (
          <Alert variant="info">
            <AlertDescription>{testResult}</AlertDescription>
          </Alert>
        )}
        {NOTIFICATION_KINDS.map((k) => (
          <label key={k.kind} className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={prefs[k.kind]}
              onCheckedChange={(v) =>
                setNotificationEnabled(k.kind, v === true)
              }
            />
            <span className="flex flex-col">
              {k.label}
              <span className="text-xs text-muted-foreground">{k.hint}</span>
            </span>
          </label>
        ))}
      </CardContent>
    </Card>
  );
}

type PortalDraft = VendorPortal & { password: string; totpSecret: string };

const TEST_ENVIRONMENTS: { id: TestEnvironment; label: string }[] = [
  { id: "dev", label: "Technical test (DEV)" },
  { id: "staging", label: "FA test (staging)" },
  { id: "local", label: "Local test" },
];

function portalProblem(list: VendorPortal[]): string | undefined {
  const bad = list.find(
    (p) => !p.name.trim() || !/^https:\/\//i.test(p.url.trim()),
  );
  return bad
    ? `${bad.name.trim() || "a portal"} needs a name and an https sign-in URL.`
    : undefined;
}

function PortalSettings() {
  const loaded = useLoad<VendorPortal[]>("/api/portals");
  const [portals, setPortals] = useState<PortalDraft[]>();
  const reset = (list: VendorPortal[]): void =>
    setPortals(list.map((p) => ({ ...p, password: "", totpSecret: "" })));
  useEffect(() => {
    if (loaded.data) {
      reset(loaded.data);
    }
  }, [loaded.data]);
  const submit = async (
    list: PortalDraft[],
    clear?: { id: string; field: "password" | "totpSecret" },
  ): Promise<void> => {
    const next = await put<VendorPortal[]>("/api/portals", {
      portals: list.map(
        ({ passwordSet: _p, totpSet: _t, password, totpSecret, ...p }) => ({
          ...p,
          ...(password ? { password } : {}),
          ...(totpSecret ? { totpSecret } : {}),
          ...(clear && clear.id === p.id ? { [clear.field]: "" } : {}),
        }),
      ),
    });
    // Keeps what was typed meanwhile; takes the ids and stored-secret flags from the server.
    setPortals((cur) =>
      cur?.map((p, i) => {
        const saved = next[i];
        const sent = list[i];
        return saved
          ? {
              ...p,
              id: saved.id,
              passwordSet: saved.passwordSet,
              totpSet: saved.totpSet,
              password: sent && p.password === sent.password ? "" : p.password,
              totpSecret:
                sent && p.totpSecret === sent.totpSecret ? "" : p.totpSecret,
            }
          : p;
      }),
    );
  };
  const [clearError, setClearError] = useState<string>();
  const autosave = useAutoSave(
    portals?.map(
      ({
        password: _p,
        totpSecret: _t,
        passwordSet: _ps,
        totpSet: _ts,
        ...p
      }) => p,
    ),
    () => submit(portals ?? []),
    (list) => portalProblem(list as VendorPortal[]),
  );
  useSaveStatusSlot(autosave.state, autosave.message);
  if (!portals) {
    return loaded.error ? (
      <Alert variant="destructive">
        <AlertDescription>{loaded.error}</AlertDescription>
      </Alert>
    ) : null;
  }
  const setPortal = (i: number, patch: Partial<PortalDraft>): void =>
    setPortals(portals.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const clearSecret = (id: string, field: "password" | "totpSecret"): void => {
    setClearError(undefined);
    submit(portals, { id, field }).catch((e: Error) =>
      setClearError(e.message),
    );
  };
  const flushSecret = (typed: string): void => {
    if (typed) {
      void autosave.flush();
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GlobeIcon className="size-4 text-muted-foreground" /> Vendor portals
        </CardTitle>
        <CardDescription>
          Accounts the tester signs in to with the Playwright browser to confirm
          each result in the vendor portal (for example Partner Center on the UK
          instance). Passwords and authenticator keys are encrypted; the agent
          only gets a placeholder name that the browser server replaces when
          typing, and gets MFA codes from the app.
        </CardDescription>
        <CardAction className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setPortals([
                ...portals,
                {
                  id: "",
                  name: "Partner Center UK",
                  vendor: "Microsoft",
                  instance: "UK",
                  url: "https://partner.microsoft.com/dashboard",
                  username: "",
                  environments: ["dev", "local"],
                  notes: "",
                  passwordSet: false,
                  totpSet: false,
                  password: "",
                  totpSecret: "",
                },
              ])
            }
          >
            <PlusIcon /> Add portal
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {portals.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No portal yet. Tests then judge on API responses, logs and databases
            only.
          </p>
        )}
        {portals.map((p, i) => (
          <div
            key={p.id || `new-${i}`}
            className="flex flex-col gap-4 rounded-lg border p-4"
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Name">
                <Input
                  value={p.name}
                  onChange={(e) => setPortal(i, { name: e.target.value })}
                />
              </Field>
              <Field label="Vendor">
                <Input
                  value={p.vendor}
                  placeholder="Microsoft"
                  onChange={(e) => setPortal(i, { vendor: e.target.value })}
                />
              </Field>
              <Field label="Instance">
                <Input
                  value={p.instance}
                  placeholder="UK"
                  onChange={(e) => setPortal(i, { instance: e.target.value })}
                />
              </Field>
              <Field label="Sign-in URL">
                <Input
                  className="font-mono"
                  value={p.url}
                  onChange={(e) => setPortal(i, { url: e.target.value })}
                />
              </Field>
              <Field label="User">
                <Input
                  value={p.username}
                  placeholder="someone@tenant.onmicrosoft.com"
                  onChange={(e) => setPortal(i, { username: e.target.value })}
                />
              </Field>
              <Field label="Password">
                <div className="flex gap-2">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={p.password}
                    placeholder={
                      p.passwordSet ? "Stored; type to replace" : "Not set"
                    }
                    onChange={(e) => setPortal(i, { password: e.target.value })}
                    onBlur={() => flushSecret(p.password)}
                  />
                  {p.passwordSet && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => clearSecret(p.id, "password")}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </Field>
            </div>
            <Field
              label="Authenticator key (optional)"
              hint="The base32 key shown under 'Can't scan the QR code?' when you add an authenticator app to the account (My Sign-ins > Security info > Add method > Authenticator app > I want to use a different authenticator app). Without it, the agent asks you when the portal requires MFA."
            >
              <div className="flex gap-2 sm:max-w-md">
                <Input
                  type="password"
                  autoComplete="off"
                  value={p.totpSecret}
                  placeholder={
                    p.totpSet ? "Stored; type to replace" : "Not set"
                  }
                  onChange={(e) => setPortal(i, { totpSecret: e.target.value })}
                  onBlur={() => flushSecret(p.totpSecret)}
                />
                {p.totpSet && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => clearSecret(p.id, "totpSecret")}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </Field>
            <Field
              label="Notes for the tester"
              hint="Where to look in the portal, test customers, traps. No secrets."
            >
              <Textarea
                rows={2}
                value={p.notes}
                onChange={(e) => setPortal(i, { notes: e.target.value })}
              />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap gap-4">
                {TEST_ENVIRONMENTS.map((env) => (
                  <Label key={env.id} className="cursor-pointer font-normal">
                    <Checkbox
                      checked={p.environments.includes(env.id)}
                      onCheckedChange={(v) =>
                        setPortal(i, {
                          environments:
                            v === true
                              ? [...p.environments, env.id]
                              : p.environments.filter((x) => x !== env.id),
                        })
                      }
                    />
                    {env.label}
                  </Label>
                ))}
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setPortals(portals.filter((_, j) => j !== i))}
              >
                <Trash2Icon /> Remove
              </Button>
            </div>
          </div>
        ))}
        {clearError && (
          <Alert variant="destructive">
            <AlertDescription>{clearError}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}

export interface DeployConfigView {
  organization: string;
  project: string;
  repository: string;
  stgPipelineId: number;
  prdPipelineId: number;
  datadogEnv: { stg: string; prd: string };
  argocdUrl: { stg: string; prd: string };
  argocdToken: { stg: boolean; prd: boolean };
  teamsAnnounce: boolean;
  teamsWebhook: boolean;
  teamsWebhookDefault: string;
}

function DeploySettings() {
  const loaded = useLoad<DeployConfigView>("/api/deploy/config");
  const [c, setC] = useState<DeployConfigView>();
  const [tokens, setTokens] = useState({ stg: "", prd: "" });
  const [webhook, setWebhook] = useState("");
  const [webhookError, setWebhookError] = useState<string>();
  useEffect(() => setC(loaded.data), [loaded.data]);
  const send = async (
    v: DeployConfigView,
    resetWebhook = false,
  ): Promise<void> => {
    const sent = { tokens, webhook };
    const {
      argocdToken: _t,
      teamsWebhook: _w,
      teamsWebhookDefault: _d,
      ...rest
    } = v;
    const next = await put<DeployConfigView>("/api/deploy/config", {
      ...rest,
      ...(sent.tokens.stg || sent.tokens.prd
        ? {
            argocdToken: {
              ...(sent.tokens.stg ? { stg: sent.tokens.stg } : {}),
              ...(sent.tokens.prd ? { prd: sent.tokens.prd } : {}),
            },
          }
        : {}),
      ...(resetWebhook
        ? { teamsWebhook: "" }
        : sent.webhook
          ? { teamsWebhook: sent.webhook }
          : {}),
    });
    setC(
      (cur) =>
        cur && {
          ...cur,
          argocdToken: next.argocdToken,
          teamsWebhook: next.teamsWebhook,
        },
    );
    setTokens((cur) => ({
      stg: cur.stg === sent.tokens.stg ? "" : cur.stg,
      prd: cur.prd === sent.tokens.prd ? "" : cur.prd,
    }));
    setWebhook((cur) => (cur === sent.webhook ? "" : cur));
  };
  const autosave = useAutoSave(
    c && { ...c, argocdToken: undefined, teamsWebhook: undefined },
    () => (c ? send(c) : Promise.resolve()),
  );
  useSaveStatusSlot(autosave.state, autosave.message);
  if (!c) {
    return loaded.error ? (
      <Alert variant="destructive">
        <AlertDescription>{loaded.error}</AlertDescription>
      </Alert>
    ) : null;
  }
  const flushSecret = (typed: string): void => {
    if (typed) {
      void autosave.flush();
    }
  };
  const secret = (set: boolean): string =>
    set ? "Stored; type to replace" : "Not set";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RocketIcon className="size-4 text-muted-foreground" /> Release
          pipelines
        </CardTitle>
        <CardDescription>
          Releases go through the {c.repository} pipelines {c.stgPipelineId}{" "}
          (dev to stg) and {c.prdPipelineId} (stg to prd). The rollout is
          checked with Argo CD when configured, otherwise with Datadog.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {(["stg", "prd"] as const).map((env) => (
            <div key={env} className="flex flex-col gap-4">
              <Field label={`Argo CD URL (${env})`}>
                <Input
                  value={c.argocdUrl[env]}
                  placeholder="https://argocd.example.com"
                  onChange={(e) =>
                    setC({
                      ...c,
                      argocdUrl: { ...c.argocdUrl, [env]: e.target.value },
                    })
                  }
                />
              </Field>
              <Field
                label={`Argo CD token (${env}, optional)`}
                hint="An Argo CD API token adds the sync and health check. Without it, the rollout is checked with the image tag in Datadog logs."
              >
                <Input
                  type="password"
                  value={tokens[env]}
                  placeholder={secret(c.argocdToken[env])}
                  onChange={(e) =>
                    setTokens({ ...tokens, [env]: e.target.value })
                  }
                  onBlur={() => flushSecret(tokens[env])}
                />
              </Field>
              <Field label={`Datadog env tag (${env})`}>
                <Input
                  value={c.datadogEnv[env]}
                  onChange={(e) =>
                    setC({
                      ...c,
                      datadogEnv: { ...c.datadogEnv, [env]: e.target.value },
                    })
                  }
                />
              </Field>
            </div>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={c.teamsAnnounce}
            onCheckedChange={(v) => setC({ ...c, teamsAnnounce: v === true })}
          />
          Announce in Teams when the release PR is ready (you see the message
          first; it is sent after 10 seconds unless you edit or cancel it)
        </label>
        <Field
          label="Teams Workflows webhook"
          hint={
            c.teamsWebhook
              ? "Using your webhook."
              : "No webhook: releases are not announced. Paste a Teams workflow webhook URL to announce them."
          }
        >
          <div className="flex gap-2">
            <Input
              type="password"
              value={webhook}
              placeholder={
                c.teamsWebhook
                  ? "Custom webhook stored; type to replace"
                  : "Default webhook"
              }
              onChange={(e) => setWebhook(e.target.value)}
              onBlur={() => flushSecret(webhook)}
            />
            {c.teamsWebhook && (
              <Button
                variant="outline"
                onClick={() =>
                  void send(c, true).catch((e: Error) =>
                    setWebhookError(e.message),
                  )
                }
              >
                Use default
              </Button>
            )}
          </div>
        </Field>
        {webhookError && (
          <Alert variant="destructive">
            <AlertDescription>{webhookError}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}

export interface LibraryFile {
  path: string;
  kind: "agent" | "skill";
  name: string;
  size: number;
}

interface LibraryEntry {
  path: string;
  content: string;
}

/** Reads export bundles (.json), agent files (*.md) and skill files (SKILL.md, named by their front matter). */
async function readLibraryUploads(list: FileList): Promise<LibraryEntry[]> {
  const files: LibraryEntry[] = [];
  for (const f of Array.from(list)) {
    const text = await f.text();
    if (/\.json$/i.test(f.name)) {
      const bundle = JSON.parse(text) as {
        format?: string;
        files?: LibraryEntry[];
      };
      if (bundle.format !== "orrery-library" || !Array.isArray(bundle.files)) {
        throw new Error(`${f.name} is not a Orrery agents and skills export.`);
      }
      files.push(...bundle.files);
    } else if (f.name === "SKILL.md") {
      const name = /^name:\s*["']?([\w.-]+)/m.exec(text)?.[1];
      if (!name) {
        throw new Error(`${f.name} has no "name:" in its front matter.`);
      }
      files.push({ path: `skills/${name}/SKILL.md`, content: text });
    } else if (/\.md$/i.test(f.name)) {
      files.push({ path: `agents/${f.name}`, content: text });
    } else {
      throw new Error(
        `${f.name}: pick .json exports, agent .md files or SKILL.md files.`,
      );
    }
  }

  return files;
}

export function LibraryPage() {
  const list = useLoad<LibraryFile[]>("/api/library");
  const [path, setPath] = useState<string>();
  const [content, setContent] = useState("");
  const [message, setMessage] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const upload = useRef<HTMLInputElement>(null);
  const importFiles = async (selected: FileList): Promise<void> => {
    try {
      const files = await readLibraryUploads(selected);
      const first = await post<{ imported: string[]; skipped: string[] }>(
        "/api/library/import",
        { files },
      );
      let imported = first.imported.length;
      let kept = first.skipped.length;
      if (
        kept &&
        confirm(
          `${kept} already exist:\n${first.skipped.join("\n")}\n\nOverwrite them?`,
        )
      ) {
        const again = await post<{ imported: string[] }>(
          "/api/library/import",
          {
            files: files.filter((f) => first.skipped.includes(f.path)),
            overwrite: true,
          },
        );
        imported += again.imported.length;
        kept -= again.imported.length;
      }
      setNotice({
        text: `Imported ${imported} file${imported === 1 ? "" : "s"}${kept ? `, kept ${kept} existing` : ""}.`,
      });
      list.reload();
      if (path) {
        void open(path);
      }
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true });
    }
  };
  const open = async (p: string): Promise<void> => {
    setPath(p);
    setMessage(undefined);
    setContent(
      (
        await get<{ content: string }>(
          `/api/library/file?path=${encodeURIComponent(p)}`,
        )
      ).content,
    );
  };
  const create = (kind: "agent" | "skill"): void => {
    const name = prompt(
      `${kind === "agent" ? "Agent" : "Skill"} name (letters, digits, -)`,
    )?.trim();
    if (!name || !/^[\w.-]+$/.test(name)) {
      return;
    }
    const p =
      kind === "agent" ? `agents/${name}.agent.md` : `skills/${name}/SKILL.md`;
    setPath(p);
    setContent(
      kind === "agent"
        ? `---\nname: ${name}\ndescription: What this agent does.\ntools: ["read", "search", "execute", "orchestrator/*"]\n---\n\nInstructions...\n`
        : `---\nname: ${name}\ndescription: When to use this skill.\n---\n\n1. Step one\n`,
    );
  };
  return (
    <div className="page">
      <PageHeader
        title="Agents &amp; skills"
        description="Copilot CLI agents (~/.copilot/agents) and skills (~/.copilot/skills) used by work item runs, tests and automations."
        actions={
          <>
            <Button variant="outline" onClick={() => create("agent")}>
              <PlusIcon /> Agent
            </Button>
            <Button variant="outline" onClick={() => create("skill")}>
              <PlusIcon /> Skill
            </Button>
            <Button
              variant="outline"
              onClick={() => upload.current?.click()}
              title="Import an export (.json), agent files (.md) or SKILL.md files"
            >
              <UploadIcon /> Import
            </Button>
            <Button
              variant="outline"
              disabled={!list.data?.length}
              onClick={() =>
                void download("/api/library/export", "agents-and-skills.json")
              }
              title="Download every agent and skill as one JSON file"
            >
              <DownloadIcon /> Export all
            </Button>
            <input
              ref={upload}
              type="file"
              accept=".json,.md"
              multiple
              hidden
              onChange={(e) => {
                const files = e.target.files;
                if (files?.length) {
                  void importFiles(files).finally(() => (e.target.value = ""));
                }
              }}
            />
          </>
        }
      />
      {notice && (
        <Alert variant={notice.error ? "destructive" : "info"}>
          {notice.error ? <CircleAlertIcon /> : <InfoIcon />}
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <Card className="gap-0 py-2">
          {list.data?.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No agents or skills yet.
            </p>
          )}
          {list.data?.map((f) => (
            <Button
              variant="ghost"
              key={f.path}
              className={cn(
                "h-auto w-full justify-start rounded-none px-4 py-2 font-normal",
                f.path === path && "bg-muted font-medium",
              )}
              onClick={() => void open(f.path)}
            >
              {f.kind === "agent" ? (
                <BotIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <SparklesIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{f.name}</span>
              <Badge variant="secondary" className="ml-auto">
                {f.kind}
              </Badge>
            </Button>
          ))}
        </Card>
        {path ? (
          <Card>
            <CardHeader>
              <CardTitle className="truncate font-mono text-sm">
                {path}
              </CardTitle>
              <CardAction className="flex gap-2">
                <Button
                  size="sm"
                  onClick={() =>
                    void put("/api/library/file", { path, content })
                      .then(() => (setMessage("Saved"), list.reload()))
                      .catch((e: Error) => setMessage(e.message))
                  }
                >
                  <SaveIcon /> Save
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!list.data?.some((f) => f.path === path)}
                  title="Download this file as an importable JSON export"
                  onClick={() =>
                    void download(
                      `/api/library/export?paths=${encodeURIComponent(path)}`,
                      `${path.split("/").pop() ?? "export"}.json`,
                    )
                  }
                >
                  <DownloadIcon /> Export
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Delete"
                  title="Delete"
                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  onClick={() =>
                    confirm(`Delete ${path}?`) &&
                    void del(
                      `/api/library/file?path=${encodeURIComponent(path)}`,
                    ).then(() => (setPath(undefined), list.reload()))
                  }
                >
                  <Trash2Icon />
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {message && (
                <Alert variant="info">
                  <InfoIcon />
                  <AlertDescription>{message}</AlertDescription>
                </Alert>
              )}
              <Textarea
                className="min-h-[60vh] bg-code font-mono text-xs"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </CardContent>
          </Card>
        ) : (
          <EmptyState
            icon={<BotIcon />}
            title="Pick an agent or skill"
            description="Select a file on the left to edit it, or create a new agent or skill."
          />
        )}
      </div>
    </div>
  );
}

export interface AuditRow {
  id: number;
  ts: number;
  server: string;
  tool: string;
  source: string;
  args: string;
  ok: number;
  duration_ms: number;
  error?: string;
}

export function AuditPage() {
  const list = useLoad<AuditRow[]>("/api/audit?limit=300");
  return (
    <div className="page">
      <PageHeader
        title="Tool call audit"
        description="Every MCP tool call made by chats, agents and automations, with arguments (secrets masked)."
        actions={
          <Button variant="outline" onClick={list.reload}>
            <RefreshCwIcon /> Refresh
          </Button>
        }
      />
      {list.data?.length === 0 ? (
        <EmptyState
          icon={<ScrollTextIcon />}
          title="No tool calls yet"
          description="Tool calls appear here once an agent uses an MCP server."
        />
      ) : (
        <Card className="py-0">
          <Table className="text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Server</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>Arguments</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data?.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {timeAgo(r.ts)}
                  </TableCell>
                  <TableCell className="font-medium">{r.server}</TableCell>
                  <TableCell className="font-mono text-xs">{r.tool}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {r.source}
                  </TableCell>
                  <TableCell className="max-w-56">
                    <Badge variant={r.ok ? "success" : "destructive"}>
                      {r.ok ? "ok" : "error"} {r.duration_ms}ms
                    </Badge>
                    {r.error && (
                      <div className="mt-1 truncate text-xs text-destructive">
                        {r.error}
                      </div>
                    )}
                  </TableCell>
                  <TableCell
                    className="max-w-md truncate font-mono text-xs text-muted-foreground"
                    title={r.args}
                  >
                    {r.args}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
