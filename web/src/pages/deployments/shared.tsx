import { CheckCircle2Icon, CircleDashedIcon, CircleXIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

export type DeployEnv = "stg" | "prd";

export type DeployMode = "start" | "watch";

export type DeployStatus =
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

export const STATUS: Record<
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
export function releaseWarnings(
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

export function Step({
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
export function contributorRows(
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

export function useNow(active: boolean): number {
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
