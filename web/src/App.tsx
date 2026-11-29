import {
  ActivityIcon,
  BotIcon,
  CalendarClockIcon,
  ClipboardListIcon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  LockIcon,
  MessageSquareTextIcon,
  MoonIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PlugIcon,
  RabbitIcon,
  RocketIcon,
  RouteIcon,
  ScrollTextIcon,
  ServerIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SunIcon,
  WorkflowIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  SessionsPanel,
  useSessionsPrefs,
  useSessionsTree,
} from "@/components/SessionsPanel";
import { ReviewRequests, useReviewRequests } from "@/components/ReviewRequests";
import { UsageWidget } from "@/components/UsageWidget";
import { UpdateBanner } from "@/components/UpdateBanner";
import { DemoBanner } from "@/components/DemoBanner";
import { cn } from "@/lib/utils";
import { useBrowserNotifications } from "@/lib/notifications";
import { useTheme } from "@/theme";
import { get, post, useEvents, useLoad } from "./api";
import { isDemoMode } from "./demo/mode";
import { AutomationsPage } from "./pages/Automations";
import { DeploymentsPage } from "./pages/Deployments";
import { AnnouncementDialog } from "./pages/deployments/AnnouncementDialog";
import type { Deployment } from "./pages/deployments/shared";
import { DependabotPage, type DependabotView } from "./pages/Dependabot";
import { E2ePage } from "./pages/E2e";
import { FlowsPage } from "./pages/Flows";
import type { Flow } from "./pages/flows/shared";
import { InvestigatePage, RunsPage } from "./pages/Investigate";
import { McpServersPage } from "./pages/McpServers";
import { MonitoringPage } from "./pages/Monitoring";
import { ServicesPage } from "./pages/monitoring/Services";
import { RabbitMqPage } from "./pages/RabbitMq";
import { AuditPage } from "./pages/Audit";
import { LibraryPage } from "./pages/Library";
import { SettingsPage } from "./pages/Settings";
import { LoginPage, SetupPage } from "./pages/Setup";
import { WorkItemsPage } from "./pages/WorkItems";
import type { McpStatus, RunSnapshot } from "./types";

export interface AuthState {
  passphraseSet: boolean;
  authenticated: boolean;
  /** No passphrase yet: the server serves nothing else until one is set. */
  setupRequired: boolean;
  setupCompleted: boolean;
}

interface NavItem {
  path: string;
  label: string;
  icon: ReactNode;
  children?: NavItem[];
}

const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: "Daily",
    items: [
      { path: "/investigate", label: "Chat", icon: <MessageSquareTextIcon /> },
      { path: "/runs", label: "Runs", icon: <WorkflowIcon /> },
      {
        path: "/monitoring",
        label: "Monitoring",
        icon: <ActivityIcon />,
        children: [
          { path: "/monitoring", label: "Reports", icon: <ScrollTextIcon /> },
          {
            path: "/monitoring/services",
            label: "Services",
            icon: <ServerIcon />,
          },
        ],
      },
      {
        path: "/dependabot",
        label: "Dependabot",
        icon: <GitPullRequestIcon />,
      },
    ],
  },
  {
    group: "Delivery",
    items: [
      { path: "/workitems", label: "Work items", icon: <ClipboardListIcon /> },
      { path: "/flows", label: "Flows", icon: <RouteIcon /> },
      { path: "/e2e", label: "E2E tests", icon: <FlaskConicalIcon /> },
      { path: "/deployments", label: "Deployments", icon: <RocketIcon /> },
    ],
  },
  {
    group: "Tools",
    items: [
      {
        path: "/automations",
        label: "Automations",
        icon: <CalendarClockIcon />,
      },
      { path: "/rabbitmq", label: "RabbitMQ", icon: <RabbitIcon /> },
    ],
  },
  {
    group: "Configuration",
    items: [
      { path: "/mcp", label: "MCP servers", icon: <PlugIcon /> },
      { path: "/library", label: "Agents & skills", icon: <BotIcon /> },
      { path: "/audit", label: "Audit", icon: <ShieldCheckIcon /> },
      { path: "/settings", label: "Settings", icon: <SettingsIcon /> },
    ],
  },
];

/** What a menu item has to say: the most important state as one small badge, every state in its tooltip. */
interface NavSignal {
  tone: "error" | "attention" | "ready" | "active";
  /** Shown in the badge; a spinner when busy without a count, "!" otherwise. */
  count?: number;
  busy?: boolean;
  tooltip: string;
}

const TONES: Record<NavSignal["tone"], string> = {
  error: "bg-destructive text-white",
  attention: "bg-amber-500 text-amber-950",
  ready: "bg-emerald-500 text-emerald-950",
  active: "bg-sky-500/15 text-sky-600 dark:text-sky-300",
};

function NavBadge({ signal: s }: { signal: NavSignal }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
            TONES[s.tone],
          )}
          aria-label={s.tooltip}
        >
          {s.count !== undefined ? (
            s.count
          ) : s.busy ? (
            <Spinner className="size-3" />
          ) : (
            "!"
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="right">{s.tooltip}</TooltipContent>
    </Tooltip>
  );
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;
const tooltipOf = (...parts: (string | false | undefined)[]): string =>
  parts.filter(Boolean).join(" · ");

function useHashPath(): [string, (p: string) => void] {
  const read = (): string =>
    window.location.hash.replace(/^#/, "") || "/investigate";
  const [path, setPath] = useState(read);
  useEffect(() => {
    const on = (): void => setPath(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // Sign-ins moved into Settings; old links and bookmarks land there.
  useEffect(() => {
    if (path === "/signins") {
      window.location.replace("#/settings/accounts");
    }
  }, [path]);
  return [path, useCallback((p: string) => (window.location.hash = p), [])];
}

function Shell() {
  const [path, navigate] = useHashPath();
  const mcp = useLoad<McpStatus[]>("/api/mcp");
  const waiting = useLoad<RunSnapshot[]>("/api/runs?limit=100");
  const monitor = useLoad<{ latest: { status: string } | null }>(
    "/api/monitoring",
  );
  useEvents("monitoring", () => monitor.reload());
  const deploys = useLoad<{ items: Deployment[] }>("/api/deploy");
  useEvents("deploy", () => deploys.reload());
  useEvents("mcp", () => mcp.reload());
  const flowList = useLoad<Flow[]>("/api/flows");
  useEvents("flow", () => flowList.reload());
  const dependabot = useLoad<DependabotView>("/api/dependabot");
  useEvents("dependabot", () => dependabot.reload());
  const e2eRuns = useLoad<{ status: string }[]>("/api/e2e/runs?limit=50");
  useEvents("e2e.run", () => e2eRuns.reload());
  useBrowserNotifications(navigate);
  const [sessions, updateSessions] = useSessionsPrefs();
  const sessionsTree = useSessionsTree(sessions.showArchived);
  const reviewRequests = useReviewRequests();
  useEvents("run", (e) => {
    if ((e.data as { snapshot?: RunSnapshot }).snapshot) {
      waiting.reload();
    }
  });
  const [, section, id] = path.split("/");
  const failing = (mcp.data ?? []).filter(
    (s) => s.enabled && (s.state === "failed" || s.state === "needs-auth"),
  ).length;
  const needsInput = (waiting.data ?? []).filter(
    (r) => r.status === "needsInput",
  ).length;
  const active = (waiting.data ?? []).filter((r) =>
    [
      "running",
      "coding",
      "reviewing",
      "fixing",
      "publishing",
      "testing",
      "subtasking",
    ].includes(r.status),
  ).length;
  let page;
  switch (section) {
    case "monitoring":
      page =
        id === "services" ? (
          <ServicesPage />
        ) : (
          <MonitoringPage reportId={id} navigate={navigate} />
        );
      break;
    case "workitems":
      page = <WorkItemsPage navigate={navigate} />;
      break;
    case "flows":
      page = <FlowsPage flowId={id} navigate={navigate} />;
      break;
    case "e2e":
      page = <E2ePage path={path} navigate={navigate} />;
      break;
    case "deployments":
      page = <DeploymentsPage deploymentId={id} navigate={navigate} />;
      break;
    case "automations":
      page = <AutomationsPage navigate={navigate} />;
      break;
    case "dependabot":
      page = <DependabotPage />;
      break;
    case "rabbitmq":
      page = <RabbitMqPage />;
      break;
    case "runs":
      page = <RunsPage runId={id} navigate={navigate} />;
      break;
    case "mcp":
      page = <McpServersPage />;
      break;
    case "signins":
      page = <SettingsPage section="accounts" />;
      break;
    case "library":
      page = <LibraryPage />;
      break;
    case "audit":
      page = <AuditPage />;
      break;
    case "settings":
      page = <SettingsPage section={id} />;
      break;
    case "setup":
      page = (
        <SetupPage passphraseSet onFinished={() => navigate("/investigate")} />
      );
      break;
    default:
      page = <InvestigatePage runId={id} navigate={navigate} />;
  }
  const monitorStatus = monitor.data?.latest?.status;
  const sessionsPanel = (
    <SessionsPanel
      tree={sessionsTree}
      footer={<ReviewRequests view={reviewRequests} />}
      prefs={sessions}
      update={updateSessions}
      selected={
        section === "runs" || section === "investigate" ? id : undefined
      }
      navigate={navigate}
    />
  );
  const readyToMerge = (deploys.data?.items ?? []).filter(
    (d) => d.status === "ready-to-merge",
  ).length;
  const flowsNeedYou = (flowList.data ?? []).filter(
    (f) => f.status === "attention",
  ).length;
  const flowsRunning = (flowList.data ?? []).filter(
    (f) => f.status === "running",
  ).length;
  const deploying = (deploys.data?.items ?? []).filter(
    (d) =>
      d.status === "queued" ||
      d.status === "awaiting-approval" ||
      d.status === "merged",
  ).length;
  const pending = dependabot.data?.pending ?? 0;
  const e2eWaiting = (e2eRuns.data ?? []).filter(
    (r) => r.status === "waiting",
  ).length;
  const e2eRunning = (e2eRuns.data ?? []).filter(
    (r) => r.status === "running",
  ).length;
  const signalOf = (p: string): NavSignal | undefined => {
    switch (p) {
      case "sessions":
      case "/runs": {
        const noun = p === "/runs" ? "run" : "session";
        if (needsInput) {
          return {
            tone: "attention",
            count: needsInput,
            tooltip: tooltipOf(
              `${plural(needsInput, noun)} waiting for you`,
              active > 0 && `${active} working`,
            ),
          };
        }
        return active
          ? {
              tone: "active",
              count: active,
              tooltip: `${plural(active, noun)} working`,
            }
          : undefined;
      }
      case "/mcp":
        return failing
          ? {
              tone: "error",
              count: failing,
              tooltip: `${plural(failing, "server")} failed or ${failing === 1 ? "needs" : "need"} a sign-in`,
            }
          : undefined;
      case "/monitoring":
        if (monitorStatus === "waiting") {
          return { tone: "attention", tooltip: "The monitoring run needs you" };
        }
        return monitorStatus === "running" || monitorStatus === "checking"
          ? {
              tone: "active",
              busy: true,
              tooltip: "Monitoring run in progress",
            }
          : undefined;
      case "/flows":
        if (flowsNeedYou) {
          return {
            tone: "attention",
            count: flowsNeedYou,
            tooltip: tooltipOf(
              `${plural(flowsNeedYou, "flow")} ${flowsNeedYou === 1 ? "needs" : "need"} you`,
              flowsRunning > 0 && `${flowsRunning} running`,
            ),
          };
        }
        return flowsRunning
          ? {
              tone: "active",
              count: flowsRunning,
              tooltip: `${plural(flowsRunning, "flow")} running`,
            }
          : undefined;
      case "/e2e":
        if (e2eWaiting) {
          return {
            tone: "attention",
            count: e2eWaiting,
            tooltip: tooltipOf(
              `${plural(e2eWaiting, "test run")} ${e2eWaiting === 1 ? "waits" : "wait"} for your check`,
              e2eRunning > 0 && `${e2eRunning} running`,
            ),
          };
        }
        return e2eRunning
          ? {
              tone: "active",
              count: e2eRunning,
              tooltip: `${plural(e2eRunning, "test run")} running`,
            }
          : undefined;
      case "/deployments":
        if (readyToMerge) {
          return {
            tone: "ready",
            count: readyToMerge,
            tooltip: tooltipOf(
              `${plural(readyToMerge, "release")} ready to merge`,
              deploying > 0 && `${deploying} in progress`,
            ),
          };
        }
        return deploying
          ? {
              tone: "active",
              count: deploying,
              tooltip: `${plural(deploying, "release")} in progress`,
            }
          : undefined;
      case "/dependabot":
        if (dependabot.data?.attention) {
          return {
            tone: "error",
            tooltip: tooltipOf(
              "The last run needs attention",
              pending > 0 && `${plural(pending, "pull request")} waiting`,
            ),
          };
        }
        if (pending) {
          return {
            tone: "attention",
            count: pending,
            tooltip: tooltipOf(
              `${plural(pending, "pull request")} waiting`,
              dependabot.data?.working && "run in progress",
            ),
          };
        }
        return dependabot.data?.working
          ? { tone: "active", busy: true, tooltip: "Run in progress" }
          : undefined;
      default:
        return undefined;
    }
  };
  const indicators = (p: string): ReactNode => {
    const signal = signalOf(p);
    return signal && <NavBadge signal={signal} />;
  };
  return (
    <TooltipProvider>
      <AnnouncementDialog
        items={deploys.data?.items ?? []}
        onChanged={() => deploys.reload()}
        navigate={navigate}
      />
      <div className="flex h-full">
        <aside className="flex w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
          <div className="flex h-14 items-center gap-2.5 px-4">
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
              <SparklesIcon className="size-4" />
            </div>
            <div className="flex flex-col leading-tight">
              <span className="text-sm font-semibold">Orrery</span>
              <span className="text-[11px] text-muted-foreground">
                Dreams Come True
              </span>
            </div>
          </div>
          <nav className="flex flex-1 flex-col gap-4 overflow-y-auto px-2 py-3">
            <button
              type="button"
              data-slot="sidebar-button"
              aria-pressed={sessions.open}
              title={
                sessions.open
                  ? "Hide the sessions panel"
                  : "Show the sessions panel"
              }
              onClick={() => updateSessions({ open: !sessions.open })}
              className={cn(
                "flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
                sessions.open && "font-medium [&>svg]:text-primary",
              )}
            >
              {sessions.side === "right" ? (
                <PanelRightIcon />
              ) : (
                <PanelLeftIcon />
              )}
              <span className="flex-1 truncate text-left">Sessions</span>
              {indicators("sessions")}
            </button>
            {NAV.map((g) => (
              <div key={g.group} className="flex flex-col gap-0.5">
                <div className="px-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {g.group}
                </div>
                {g.items.map((n) => {
                  const on = path.startsWith(n.path);
                  const childOn = (c: NavItem): boolean =>
                    n
                      .children!.filter((x) => path.startsWith(x.path))
                      .sort((a, b) => b.path.length - a.path.length)[0] === c;
                  return (
                    <div key={n.path} className="flex flex-col gap-0.5">
                      <a
                        href={`#${n.path}`}
                        className={cn(
                          "flex h-8 items-center gap-2.5 rounded-md px-2 text-sm text-sidebar-foreground no-underline transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:no-underline [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
                          on &&
                            !n.children &&
                            "bg-sidebar-accent font-medium text-sidebar-accent-foreground [&>svg]:text-primary",
                          on &&
                            n.children &&
                            "font-medium [&>svg]:text-primary",
                        )}
                      >
                        {n.icon}
                        <span className="flex-1 truncate">{n.label}</span>
                        {indicators(n.path)}
                      </a>
                      {n.children?.map((c) => (
                        <a
                          key={c.path}
                          href={`#${c.path}`}
                          className={cn(
                            "ml-4 flex h-7 items-center gap-2 rounded-md border-l border-sidebar-border pl-3 pr-2 text-[13px] text-sidebar-foreground no-underline transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:no-underline [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
                            childOn(c) &&
                              "bg-sidebar-accent font-medium text-sidebar-accent-foreground [&>svg]:text-primary",
                          )}
                        >
                          {c.icon}
                          <span className="flex-1 truncate">{c.label}</span>
                        </a>
                      ))}
                    </div>
                  );
                })}
              </div>
            ))}
          </nav>
          <div className="flex items-center justify-end gap-1 border-t border-sidebar-border p-2">
            <ThemeToggle />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Lock"
                  onClick={() =>
                    void post("/api/auth/logout").then(() =>
                      window.location.reload(),
                    )
                  }
                >
                  <LockIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Lock the app</TooltipContent>
            </Tooltip>
          </div>
        </aside>
        {sessions.open && sessions.side === "left" && sessionsPanel}
        <div className="relative isolate flex min-w-0 flex-1 flex-col">
          <header className="relative z-20 flex h-11 shrink-0 items-center justify-end gap-2 border-b bg-background/80 px-4 backdrop-blur">
            <UsageWidget />
          </header>
          <UpdateBanner activeRuns={active} />
          {isDemoMode() && <DemoBanner navigate={navigate} />}
          <main className="min-h-0 flex-1 overflow-auto">{page}</main>
        </div>
        {sessions.open && sessions.side === "right" && sessionsPanel}
      </div>
    </TooltipProvider>
  );
}

function ThemeToggle() {
  const [theme, toggle] = useTheme();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Toggle theme"
          onClick={toggle}
        >
          {theme === "dark" ? <SunIcon /> : <MoonIcon />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {theme === "dark" ? "Light mode" : "Dark mode"}
      </TooltipContent>
    </Tooltip>
  );
}

export function App() {
  const [auth, setAuth] = useState<AuthState>();
  const load = useCallback(
    () => void get<AuthState>("/api/auth/state").then(setAuth),
    [],
  );
  useEffect(() => {
    load();
    const on = (): void => load();
    window.addEventListener("orrery:unauthorized", on);
    return () => window.removeEventListener("orrery:unauthorized", on);
  }, [load]);
  if (!auth) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
        <Spinner /> Loading...
      </div>
    );
  }
  if (auth.passphraseSet && !auth.authenticated) {
    return <LoginPage onLoggedIn={load} />;
  }
  if (!auth.setupCompleted || auth.setupRequired) {
    return (
      <div className="h-full overflow-auto">
        <SetupPage passphraseSet={auth.passphraseSet} onFinished={load} />
      </div>
    );
  }
  return <Shell />;
}
