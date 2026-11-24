import { useEffect, useState } from "react";
import { NativeSelect } from "@/components/ui/native-select";
import { get, useLoad } from "../api";
import type { SettingsView } from "../types";

export type ModelPurpose = "implement" | "chat";

interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  price?: string;
}

interface ModelsView {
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
}

/** The model to use for a purpose on an engine ('' = default engine, null = not known yet), defaulting to the last one picked for it. */
export function useModelChoice(
  purpose: ModelPurpose,
  engine: string | null = "",
): ModelChoice {
  const [view, setView] = useState<ModelsView>();
  const [error, setError] = useState<string>();
  const [model, setModel] = useState("");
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
  return {
    model,
    setModel,
    models: view?.models,
    defaultId: view?.defaultId,
    error,
    unavailable: !view && !!error,
  };
}

/** Coding runs use the coding agent: the configured one, else the default engine when it is an agent, else Copilot. */
export function codingAgent(s: SettingsView): string {
  const isAgent = (id: string): boolean => s.acpAgents.some((a) => a.id === id);
  return (
    s.engine.coder ?? (isAgent(s.engine.default) ? s.engine.default : "copilot")
  );
}

/** Model choice for implement-like runs, on the coding agent's model list. */
export function useCodingModelChoice(): ModelChoice {
  const settings = useLoad<SettingsView>("/api/settings");
  return useModelChoice(
    "implement",
    settings.data
      ? codingAgent(settings.data)
      : settings.error
        ? "copilot"
        : null,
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
}: {
  choice: ModelChoice;
  className?: string;
  size?: "sm" | "default";
}) {
  const { model, setModel, models, defaultId, error } = choice;
  return (
    <NativeSelect
      className={className}
      size={size}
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
