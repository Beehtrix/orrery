import {
  ArrowRightLeftIcon,
  BellIcon,
  BotIcon,
  FlaskConicalIcon,
  FolderGitIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  InfoIcon,
  KeyRoundIcon,
  LayoutListIcon,
  MessageSquareIcon,
  PlusIcon,
  RocketIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  WandSparklesIcon,
  XIcon,
} from "lucide-react";
import { ChatChannelSettings } from "@/components/ChatChannels";
import { type ReactNode, useEffect, useState } from "react";
import { Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { put, useLoad } from "../api";
import { SignIns } from "../components/SignIns";
import { TrackerSection } from "../components/BoardSettings";
import { GithubRepoPicker } from "../components/GithubRepoPicker";
import { ConfigShareSettings } from "../components/ConfigShare";
import {
  type SaveState,
  SaveStatus,
  SaveStatusSlot,
  useAutoSave,
  useSaveStatusSlot,
} from "@/lib/autosave";
import type { McpStatus, RepoConfig, SettingsView } from "../types";
import { MASK, cleanEngine, settingsProblem } from "./settings/shared";
import { EngineSection } from "./settings/Engines";
import { DeploySettings } from "./settings/Deploy";
import { PortalSettings } from "./settings/Portals";
import { ReviewWatchSettings } from "./settings/Reviews";
import { NotificationSettings } from "./settings/Notifications";
import { DemoModeSettings } from "./settings/Demo";

export function SettingsForm({
  sections = ["engine", "agents", "ado", "repos", "git"],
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
          trackerAccounts: v.trackerAccounts,
          trackerServer: v.trackerServer,
        }),
        repos: v.repos.filter((r) => r.name.trim() || r.url.trim()),
        git: v.git,
        branchPrefix: v.branchPrefix,
        maxReviewCycles: v.maxReviewCycles,
        permissionLevel: v.permissionLevel,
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
          flush={autosave.flush}
        />
      )}
      {sections.includes("ado") && (
        <TrackerSection
          s={s}
          setS={setS}
          tokens={trackerTokens}
          setTokens={setTrackerTokens}
          servers={servers.data}
          flush={autosave.flush}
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
      {message && (
        <Alert variant="info">
          <InfoIcon />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
    </div>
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
          "The AI engine and model, and how much agents may do on their own.",
        render: () => (
          <SettingsForm sections={["engine", "agents"]} />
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
        id: "chat",
        aliases: ["slack", "teams", "discord"],
        label: "Team chat",
        icon: <MessageSquareIcon />,
        description:
          "Notifications posted to Slack, Microsoft Teams or Discord channels, for the whole team.",
        render: () => <ChatChannelSettings />,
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
