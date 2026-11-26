import { CircleAlertIcon } from "lucide-react";
import { useEffect } from "react";
import { Field } from "@/components/layout";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { useLoad } from "../api";
import type { TrackerArea } from "../types";

export interface TeamOptions {
  project: string;
  team: string;
  areaPaths: string[];
  defaultAreaPath?: string;
  workItemTypes: string[];
  taskStates: string[];
}

export const DEFAULT_AREA_NAME = "My team";
const enc = encodeURIComponent;

/** A select fed by Azure DevOps; falls back to free text when the list cannot be read. */
function OptionSelect({
  label,
  hint,
  value,
  options,
  loading,
  error,
  disabled,
  placeholder,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options?: string[];
  loading: boolean;
  error?: string;
  disabled?: boolean;
  placeholder: string;
  onChange: (v: string) => void;
}) {
  if (error) {
    return (
      <Field
        label={label}
        hint={
          <span className="flex items-start gap-1 text-amber-700 dark:text-amber-300">
            <CircleAlertIcon className="mt-px size-3 shrink-0" /> Could not list
            them ({error}); type it instead.
          </span>
        }
      >
        <Input value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }
  const list = options ?? [];
  return (
    <Field label={label} hint={hint}>
      <NativeSelect
        value={value}
        disabled={disabled || (loading && !value)}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
      >
        <option value="">
          {loading
            ? "Loading..."
            : disabled
              ? placeholder
              : `Select ${label.toLowerCase()}...`}
        </option>
        {value && !list.includes(value) && (
          <option value={value}>
            {loading ? value : `${value} (not found)`}
          </option>
        )}
        {list.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
}

/** Azure DevOps board fields picked from the organization: organization, project, team, area path, state and types. */
export function AzureDevOpsAreaFields({
  area: a,
  onChange,
}: {
  area: TrackerArea;
  onChange: (patch: Partial<TrackerArea>) => void;
}) {
  const orgs = useLoad<string[]>("/api/ado/organizations");
  const projects = useLoad<string[]>(
    a.organization
      ? `/api/ado/projects?organization=${enc(a.organization)}`
      : undefined,
    [a.organization],
  );
  const teams = useLoad<string[]>(
    a.organization && a.project
      ? `/api/ado/teams?organization=${enc(a.organization)}&project=${enc(a.project)}`
      : undefined,
    [a.organization, a.project],
  );
  const team = useLoad<TeamOptions>(
    a.organization && a.project && a.team
      ? `/api/ado/team-options?organization=${enc(a.organization)}&project=${enc(a.project)}&team=${enc(a.team)}`
      : undefined,
    [a.organization, a.project, a.team],
  );
  // Until the new team loads, the hook still holds the options of the previous one.
  const t =
    team.data?.team === a.team && team.data.project === a.project
      ? team.data
      : undefined;

  // A newly picked team starts on its default area path and the work item types of its backlogs.
  useEffect(() => {
    if (t && !a.areaPath && t.defaultAreaPath) {
      onChange({
        areaPath: t.defaultAreaPath,
        ...(a.workItemTypes.length ? {} : { workItemTypes: t.workItemTypes }),
      });
    }
  }, [t, a.areaPath, a.workItemTypes.length, onChange]);

  const types = [...new Set([...(t?.workItemTypes ?? []), ...a.workItemTypes])];
  const toggleType = (type: string, on: boolean): void =>
    onChange({
      workItemTypes: on
        ? [...a.workItemTypes, type]
        : a.workItemTypes.filter((x) => x !== type),
    });

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <OptionSelect
          label="Organization"
          value={a.organization}
          options={orgs.data}
          loading={orgs.loading}
          error={orgs.error}
          placeholder=""
          onChange={(organization) =>
            onChange({ organization, project: "", team: "", areaPath: "" })
          }
        />
        <OptionSelect
          label="Project"
          value={a.project}
          options={projects.data}
          loading={projects.loading}
          error={projects.error}
          disabled={!a.organization}
          placeholder="Pick the organization first"
          onChange={(project) => onChange({ project, team: "", areaPath: "" })}
        />
        <OptionSelect
          label="Team"
          value={a.team}
          options={teams.data}
          loading={teams.loading}
          error={teams.error}
          disabled={!a.project}
          placeholder="Pick the project first"
          onChange={(name) =>
            onChange({
              team: name,
              areaPath: "",
              ...(!a.name.trim() || a.name === DEFAULT_AREA_NAME
                ? { name }
                : {}),
            })
          }
        />
        <OptionSelect
          label="Area path"
          hint="The backlog lists the items under it."
          value={a.areaPath}
          options={t?.areaPaths}
          loading={team.loading}
          error={team.error}
          disabled={!a.team}
          placeholder="Pick the team first"
          onChange={(areaPath) => onChange({ areaPath })}
        />
        <OptionSelect
          label="State after pull request"
          hint="A task moves to it when its pull request opens, if the task has no Review state."
          value={a.stateAfterPullRequest}
          options={t?.taskStates}
          loading={team.loading}
          error={team.error}
          disabled={!a.team}
          placeholder="Pick the team first"
          onChange={(stateAfterPullRequest) =>
            onChange({ stateAfterPullRequest })
          }
        />
      </div>
      <Field
        label="Work item types"
        hint="Listed in the backlog and estimated by Estimate sprint."
      >
        {types.length ? (
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {types.map((type) => (
              <Label
                key={type}
                className={cn(
                  "cursor-pointer font-normal",
                  t &&
                    !t.workItemTypes.includes(type) &&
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
          <span className="text-sm text-muted-foreground">
            {team.loading ? "Loading..." : "Pick the team first."}
          </span>
        )}
      </Field>
    </>
  );
}
