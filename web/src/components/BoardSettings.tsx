import {
  CheckCircle2Icon,
  CircleAlertIcon,
  LayoutListIcon,
  PlugZapIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { Field } from "@/components/layout";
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
import { cn } from "@/lib/utils";
import { post } from "../api";
import type {
  BoardCheck,
  McpStatus,
  SettingsView,
  TrackerArea,
  TrackerKind,
  TrackerProfile,
} from "../types";
import { PeoplePicker } from "./PeoplePicker";

/** Sent back for a stored secret to keep it; '' deletes it. */
const MASK = "********";

/** The profile of a tracker, sent by the server with the settings. */
export function trackerProfile(
  s: Pick<SettingsView, "trackers">,
  kind: TrackerKind,
): TrackerProfile | undefined {
  return s.trackers.find((t) => t.kind === kind)?.profile;
}

/** A new board on the tracker, with the fields the tracker prefills. */
function newBoard(profile: TrackerProfile, name = "My board"): TrackerArea {
  const initial = (key: string): string =>
    profile.fields.find((f) => f.key === key)?.initial ?? "";
  return {
    name,
    provider: profile.kind,
    organization: initial("organization"),
    project: initial("project"),
    team: initial("team"),
    areaPath: "",
    workItemTypes: [],
    stateAfterPullRequest: "",
  };
}

/** The first problem of a board that keeps it from being saved. */
export function boardProblem(
  s: Pick<SettingsView, "trackers">,
  a: TrackerArea,
): string | undefined {
  if (!a.name.trim()) {
    return "every board needs a name.";
  }
  const missing = trackerProfile(s, a.provider)?.fields.find(
    (f) => f.required && !a[f.key].trim(),
  );
  return missing
    ? `the board "${a.name}" needs its ${missing.label.toLowerCase()}.`
    : undefined;
}

function BoardCard({
  a,
  s,
  setS,
  setArea,
  tokens,
  setTokens,
  flush,
  onRemove,
}: {
  a: TrackerArea;
  s: SettingsView;
  setS: (s: SettingsView) => void;
  setArea: (patch: Partial<TrackerArea>) => void;
  tokens: Record<string, string>;
  setTokens: (tokens: Record<string, string>) => void;
  flush: () => Promise<void>;
  onRemove: () => void;
}) {
  const profile = trackerProfile(s, a.provider);
  const [check, setCheck] = useState<BoardCheck>();
  const [checking, setChecking] = useState(false);
  if (!profile) {
    return null;
  }
  const problem = boardProblem(s, a);
  const tracker = s.trackers.find((t) => t.kind === a.provider);
  const token = tokens[a.provider] ?? "";
  const sharedWith = s.areas.filter(
    (x) => x.provider === a.provider && x !== a,
  ).length;
  const test = async (): Promise<void> => {
    setChecking(true);
    try {
      // The token typed a moment ago is saved first: the test reads with the stored one.
      await flush();
      setCheck(await post<BoardCheck>("/api/boards/check", { board: a }));
    } catch (e) {
      setCheck({
        ok: false,
        message: (e as Error).message,
        types: [],
        taskStates: [],
      });
    } finally {
      setChecking(false);
    }
  };
  // Types the test found, plus any picked before.
  const types = [...new Set([...(check?.types ?? []), ...a.workItemTypes])];
  const toggleType = (type: string, on: boolean): void =>
    setArea({
      workItemTypes: on
        ? [...a.workItemTypes, type]
        : a.workItemTypes.filter((x) => x !== type),
    });
  const statesId = `task-states-${a.name.replace(/\W/g, "-")}`;

  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Name">
          <Input
            value={a.name}
            onChange={(e) => setArea({ name: e.target.value })}
          />
        </Field>
        <Field label="Tracker">
          <NativeSelect
            value={a.provider}
            onChange={(e) => {
              const next = trackerProfile(s, e.target.value as TrackerKind);
              if (next) {
                setCheck(undefined);
                setArea({ ...newBoard(next, a.name), signOff: a.signOff });
              }
            }}
          >
            {s.trackers.map((t) => (
              <option key={t.kind} value={t.kind}>
                {t.label}
              </option>
            ))}
          </NativeSelect>
        </Field>
        {profile.fields.map((f) => (
          <Field
            key={f.key}
            label={f.required ? f.label : `${f.label} (optional)`}
            hint={f.hint}
          >
            <Input
              value={a[f.key]}
              placeholder={f.placeholder}
              onChange={(e) => setArea({ [f.key]: e.target.value })}
            />
          </Field>
        ))}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={profile.token.label}
          hint={`${token === MASK ? "A token is stored. " : token ? "Saved when you leave the field or test the connection. " : ""}${profile.token.hint}${sharedWith ? ` Shared by every ${profile.label} board.` : ""}`}
        >
          <Input
            type="password"
            autoComplete="new-password"
            value={token}
            placeholder={
              tracker?.tokenSet
                ? "Stored"
                : profile.token.optional
                  ? "Not set (optional)"
                  : "Not set"
            }
            onChange={(e) =>
              setTokens({ ...tokens, [a.provider]: e.target.value })
            }
          />
        </Field>
        {profile.account && (
          <Field
            label={profile.account.label}
            hint={`${profile.account.hint}${sharedWith ? ` Shared by every ${profile.label} board.` : ""}`}
          >
            <Input
              type={profile.account.type}
              value={s.trackerAccounts[a.provider] ?? ""}
              placeholder={profile.account.placeholder}
              onChange={(e) =>
                setS({
                  ...s,
                  trackerAccounts: {
                    ...s.trackerAccounts,
                    [a.provider]: e.target.value,
                  },
                })
              }
            />
          </Field>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded-md border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {checking ? (
            <span className="flex items-center gap-2 text-muted-foreground">
              <Spinner /> Reading the board...
            </span>
          ) : check?.ok ? (
            <span className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
              <CheckCircle2Icon className="size-4 shrink-0" />{" "}
              {check.message}
            </span>
          ) : check ? (
            <span className="flex items-start gap-2 text-destructive">
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />{" "}
              <span className="break-words">{check.message}</span>
            </span>
          ) : (
            <span className="text-muted-foreground">
              {problem
                ? `Fill in the board first: ${problem}`
                : `Test the connection to list the board's ${profile.sprint.plural.toLowerCase()}, item types and states.`}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            disabled={checking || !!problem}
            onClick={() => void test()}
          >
            <PlugZapIcon /> Test connection
          </Button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Item types in the backlog"
          hint={
            types.length
              ? "None ticked lists every type."
              : `Comma-separated, for example ${profile.typesExample}. Empty lists every type; test the connection to pick from the board's types.`
          }
        >
          {types.length ? (
            <div className="flex flex-wrap gap-x-4 gap-y-2 pt-1">
              {types.map((type) => (
                <Label
                  key={type}
                  className={cn(
                    "cursor-pointer font-normal",
                    check?.ok &&
                      !check.types.includes(type) &&
                      "text-muted-foreground",
                  )}
                >
                  <Checkbox
                    checked={a.workItemTypes.includes(type)}
                    onCheckedChange={(v) => toggleType(type, v === true)}
                  />{" "}
                  {type}
                </Label>
              ))}
            </div>
          ) : (
            <Input
              value={a.workItemTypes.join(", ")}
              placeholder={profile.typesExample}
              onChange={(e) =>
                setArea({
                  workItemTypes: e.target.value.split(",").map((t) => t.trim()),
                })
              }
            />
          )}
        </Field>
        {profile.states === "workflow" && (
          <Field
            label="State after pull request"
            hint={`A ${profile.child.singular.toLowerCase()} moves to it when its pull request opens. Empty keeps it where it is.`}
          >
            <Input
              value={a.stateAfterPullRequest}
              list={statesId}
              placeholder={check?.taskStates.length ? "Pick or type a state" : "In Review"}
              onChange={(e) =>
                setArea({ stateAfterPullRequest: e.target.value })
              }
            />
            <datalist id={statesId}>
              {check?.taskStates.map((st) => <option key={st} value={st} />)}
            </datalist>
          </Field>
        )}
      </div>

      <Field
        label="Production sign-off"
        hint="Tagged in every production release announcement of this board so they can approve it."
      >
        <PeoplePicker
          board={a}
          value={a.signOff ?? []}
          onChange={(signOff) => setArea({ signOff })}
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
          onClick={onRemove}
        >
          <Trash2Icon /> Remove
        </Button>
      </div>
    </div>
  );
}

/** The boards of every tracker the app supports, each described by its tracker's profile. */
export function TrackerSection({
  s,
  setS,
  tokens,
  setTokens,
  servers,
  flush,
}: {
  s: SettingsView;
  setS: (s: SettingsView) => void;
  tokens: Record<string, string>;
  setTokens: (tokens: Record<string, string>) => void;
  servers?: McpStatus[];
  flush: () => Promise<void>;
}) {
  const setArea = (i: number, patch: Partial<TrackerArea>): void =>
    setS({
      ...s,
      areas: s.areas.map((a, j) => (j === i ? { ...a, ...patch } : a)),
    });
  const first = trackerProfile(s, "github") ?? s.trackers[0]?.profile;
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
            disabled={!first}
            onClick={() =>
              first && setS({ ...s, areas: [...s.areas, newBoard(first)] })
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
        {s.areas.map((a, i) => (
          <BoardCard
            key={i}
            a={a}
            s={s}
            setS={setS}
            setArea={(patch) => setArea(i, patch)}
            tokens={tokens}
            setTokens={setTokens}
            flush={flush}
            onRemove={() =>
              setS({ ...s, areas: s.areas.filter((_, j) => j !== i) })
            }
          />
        ))}
        <Field
          label="Tracker MCP server for agents"
          hint="The MCP server agents use to read and update work items. Empty picks the one of the default board's tracker."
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
