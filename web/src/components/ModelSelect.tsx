import { useEffect, useState } from "react";
import { NativeSelect } from "@/components/ui/native-select";
import { get, useLoad } from "../api";
import type { SettingsView } from "../types";

export type ModelPurpose = "implement" | "chat";

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  price?: string;
  efforts?: string[];
  defaultEffort?: string;
}

export interface ModelsView {
  models: ModelInfo[];
  defaultId?: string;
  configured: string | null;
  last: Partial<Record<ModelPurpose, string>>;
  error?: string;
}

let requests = new Map<string, Promise<ModelsView>>();

// Saved engine settings can change the model lists.
window.addEventListener("orrery:settings-saved", () => {
  requests = new Map();
});

/** '' is the default engine. */
function loadModels(engine: string): Promise<ModelsView> {
  let request = requests.get(engine);
  if (!request) {
    request = get<ModelsView>(
      engine
        ? `/api/models?engine=${encodeURIComponent(engine)}`
        : "/api/models",
    ).catch((e: Error) => {
      requests.delete(engine);
      throw e;
    });
    requests.set(engine, request);
  }
  return request;
}

/** Records a started run's model so the next selector opens on it, as the server does. */
export function rememberModel(purpose: ModelPurpose, id: string): void {
  for (const request of requests.values()) {
    void request
      .then((v) => {
        v.last[purpose] = id;
      })
      .catch(() => undefined);
  }
}

export interface ModelChoice {
  model: string;
  setModel: (id: string) => void;
  models?: ModelInfo[];
  defaultId?: string;
  error?: string;
  /** The list could not be loaded at all: hide the picker. */
  unavailable: boolean;
  /** Reasoning effort; empty when the model has none. */
  effort: string;
  setEffort: (effort: string) => void;
  efforts?: string[];
  defaultEffort?: string;
}

const effortKey = (purpose: ModelPurpose): string => `orrery:effort:${purpose}`;

/** The model to use for a purpose on an engine ('' = default engine, null = not known yet), defaulting to the last one picked for it; the effort follows what the model offers. */
export function useModelChoice(
  purpose: ModelPurpose,
  engine: string | null = "",
): ModelChoice {
  const [view, setView] = useState<ModelsView>();
  const [error, setError] = useState<string>();
  const [model, setModel] = useState("");
  const [picked, setPicked] = useState(
    () => localStorage.getItem(effortKey(purpose)) ?? "",
  );
  useEffect(() => {
    let cancelled = false;
    setView(undefined);
    setError(undefined);
    setModel("");
    if (engine === null) {
      return;
    }
    loadModels(engine)
      .then((v) => {
        if (cancelled) {
          return;
        }
        setView(v);
        setError(v.error);
        const preferred = [v.last[purpose], v.configured, v.defaultId].find(
          (id) => id && v.models.some((m) => m.id === id),
        );
        setModel(preferred || v.models[0]?.id || "");
      })
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [purpose, engine]);
  const info = view?.models.find((m) => m.id === model);
  return {
    model,
    setModel,
    models: view?.models,
    defaultId: view?.defaultId,
    error,
    unavailable: !view && !!error,
    effort: info?.efforts?.includes(picked)
      ? picked
      : (info?.defaultEffort ?? ""),
    setEffort: (effort) => {
      setPicked(effort);
      localStorage.setItem(effortKey(purpose), effort);
    },
    efforts: info?.efforts,
    defaultEffort: info?.defaultEffort,
  };
}

/** Coding runs use the default engine when it is an agent; with an API connection as default, the coding agent of the settings stands in. */
export function codingAgent(s: SettingsView): string | undefined {
  const isAgent = (id: string): boolean => s.acpAgents.some((a) => a.id === id);
  return isAgent(s.engine.default) ? s.engine.default : s.engine.coder;
}

/** Model choice for implement-like runs, on the coding agent's model list. */
export function useCodingModelChoice(): ModelChoice {
  const settings = useLoad<SettingsView>("/api/settings");
  return useModelChoice(
    "implement",
    settings.data ? (codingAgent(settings.data) ?? null) : null,
  );
}

/** The models of an engine ('' = default engine), once loaded. */
export function useModels(engine = ""): ModelsView | undefined {
  const [view, setView] = useState<ModelsView>();
  useEffect(() => {
    let cancelled = false;
    loadModels(engine)
      .then((v) => !cancelled && setView(v))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [engine]);
  return view;
}

/** Display name of a model, once the list is loaded. */
export function useModelName(id?: string, engine = ""): string | undefined {
  const view = useModels(engine);
  return id && (view?.models.find((m) => m.id === id)?.name ?? id);
}

const EFFORT_LABELS: Record<string, string> = {
  default: "Default effort",
  none: "No reasoning",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export const effortLabel = (effort: string): string =>
  EFFORT_LABELS[effort] ?? effort;

export function EffortSelect({
  choice,
  className,
  variant,
}: {
  choice: ModelChoice;
  className?: string;
  variant?: "default" | "ghost";
}) {
  const { effort, setEffort, efforts, defaultEffort } = choice;
  if (!efforts?.length) {
    return null;
  }
  return (
    <NativeSelect
      className={className}
      variant={variant}
      value={effort}
      title="Reasoning effort: higher thinks longer and costs more"
      aria-label="Reasoning effort"
      onChange={(e) => setEffort(e.target.value)}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {efforts.map((e) => (
        <option key={e} value={e}>
          {effortLabel(e)}
          {e === defaultEffort ? "  (default)" : ""}
        </option>
      ))}
    </NativeSelect>
  );
}


const PRICE: Record<string, string> = {
  low: "$",
  medium: "$$",
  high: "$$$",
  very_high: "$$$$",
};

export function ModelSelect({
  choice,
  className,
  size,
  variant,
}: {
  choice: ModelChoice;
  className?: string;
  size?: "sm" | "default";
  variant?: "default" | "ghost";
}) {
  const { model, setModel, models, defaultId, error } = choice;
  if (models && !models.length) {
    // The engine is connected but does not list models: it runs with its own default.
    return null;
  }
  return (
    <NativeSelect
      className={className}
      size={size}
      variant={variant}
      value={model}
      disabled={!models?.length}
      title={error ?? models?.find((m) => m.id === model)?.description}
      aria-label="Model"
      onChange={(e) => setModel(e.target.value)}
      // Keep keys out of a surrounding menu's typeahead.
      onKeyDown={(e) => e.stopPropagation()}
    >
      {!models && (
        <option value="">
          {error ? "Models unavailable" : "Loading models..."}
        </option>
      )}
      {models?.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
          {m.price && PRICE[m.price] ? `  ${PRICE[m.price]}` : ""}
          {m.id === defaultId ? "  (default)" : ""}
        </option>
      ))}
    </NativeSelect>
  );
}
