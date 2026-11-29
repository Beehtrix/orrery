import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  FolderGitIcon,
  HistoryIcon,
  RefreshCwIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Field } from "@/components/layout";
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
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  get,
  post,
  put,
  timeAgo,
  useEvents,
  useLoad,
} from "../../api";
import {
  approvedByMe,
  ignorePrs,
  PrStatus,
  type ReviewPr,
  type ReviewWatchView,
  youFirst,
} from "../../components/ReviewRequests";
import { type GithubRepo } from "../../components/GithubRepoPicker";
import { type ChipOption, ChipSelect } from "../../components/ChipSelect";
import { SaveStatus, useAutoSave, useSaveStatusSlot } from "@/lib/autosave";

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

export function ReviewWatchSettings() {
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
