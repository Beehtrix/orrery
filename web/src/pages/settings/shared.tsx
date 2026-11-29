import { boardProblem } from "../../components/BoardSettings";
import type {
  AcpAgentId,
  AcpAgentSettings,
  EngineSettings,
  SettingsView,
} from "../../types";

/** Sent back for a stored secret to keep it; '' deletes it. */
export const MASK = "********";

export interface ModelsList {
  models: { id: string; name: string }[];
  defaultId?: string;
  error?: string;
}

/** Inputs keep trailing separators while typing; empty entries are dropped on save. */
export function cleanEngine(e: EngineSettings): EngineSettings {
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

export function settingsProblem(v: SettingsView): string | undefined {
  const board = v.areas.map((a) => boardProblem(v, a)).find(Boolean);
  if (board) {
    return board;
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
