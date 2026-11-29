import {
  CpuIcon,
  ExternalLinkIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "@/components/layout";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { useLoad } from "../../api";
import {
  EngineConnection,
  useEngineCheck,
} from "../../components/EngineConnection";
import type {
  AcpAgentId,
  AcpAgentInfo,
  AcpAgentSettings,
  ApiConnection,
  ApiPreset,
  EngineSettings,
  SettingsView,
} from "../../types";
import { MASK, ModelsList } from "./shared";

/**
 * A coding agent: switch, connection (test, sign in or API key) and, once connected, the models the agent offers
 * with its default model. Before that the model is free text.
 */
function AgentCard({
  a,
  on,
  listed,
  settings,
  model,
  onModel,
  onSettings,
  onToggle,
  apiKey,
  onApiKey,
  flush,
  isDefault,
  onUseDefault,
}: {
  a: AcpAgentInfo;
  on: boolean;
  listed: boolean;
  settings: AcpAgentSettings;
  model: string;
  onModel: (model: string) => void;
  onSettings: (patch: Partial<AcpAgentSettings>) => void;
  onToggle: (on: boolean) => void;
  apiKey: string;
  onApiKey: (key: string) => void;
  flush: () => Promise<void>;
  isDefault: boolean;
  onUseDefault: () => void;
}) {
  const { check, checking, run } = useEngineCheck(a.id, flush);
  // Switched on but not connected yet: the panel asks for the sign-in or key, and the agent is enabled by the first
  // successful test.
  const [connecting, setConnecting] = useState(false);
  useEffect(() => {
    if (check?.ok && connecting && !on) {
      setConnecting(false);
      onToggle(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check]);
  // The list of a previous session (cached by the server) shows until a test replaces it.
  const cached = useLoad<ModelsList>(
    on && listed ? `/api/models?engine=${encodeURIComponent(a.id)}` : undefined,
  );
  const list = check?.ok ? check : cached.data;
  const models = list?.models ?? [];
  const defaultName = a.id === "copilot" ? "Copilot default" : "Agent default";
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label className="cursor-pointer font-normal">
          <Switch
            checked={on || connecting}
            disabled={isDefault}
            title={isDefault ? "The default engine cannot be switched off: pick another default first." : undefined}
            onCheckedChange={(next) => {
              if (!next) {
                setConnecting(false);
                onToggle(false);
              } else if (!on) {
                setConnecting(true);
              }
            }}
          />
          <span className="font-medium">{a.label}</span>
          {a.id === "copilot" && (
            <span className="text-xs text-muted-foreground">
              uses your GitHub sign-in
            </span>
          )}
          {connecting && !on && (
            <span className="text-xs text-muted-foreground">
              switched on once the connection works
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
      {(on || connecting) && (
        <>
            <EngineConnection
              check={check}
              checking={checking}
              onTest={run}
              autoTest={connecting && !on}
              signInKind={a.signIn ? a.id : undefined}
              isDefault={isDefault}
              onUseDefault={onUseDefault}
              needsHint={
                a.signIn
                  ? "Use Sign in to authenticate this agent."
                  : a.apiKeyEnv.length
                    ? "Paste an API key below, or sign in once with the agent's own CLI in a terminal."
                    : "Sign in with the agent's own CLI in a terminal."
              }
            >
              {a.apiKeyEnv.length > 0 && (
                <Field
                  label="API key (optional)"
                  hint={`${apiKey === MASK ? "A key is stored. " : apiKey ? "Saved when you leave the field or test the connection. " : "No key stored. "}Passed as ${a.apiKeyEnv.join(" / ")}. Signing in with the agent's own CLI login also works.`}
                >
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={apiKey}
                    placeholder={a.apiKeySet ? "Stored" : "Not set"}
                    onChange={(e) => onApiKey(e.target.value)}
                  />
                </Field>
              )}
            </EngineConnection>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={a.id === "copilot" ? "Model (fallback)" : "Model (optional)"}
              hint={
                a.id === "copilot"
                  ? "Used when no model was picked yet. Implement and Investigate remember your last choice."
                  : models.length
                    ? undefined
                    : "Test the connection to list the models."
              }
            >
              {models.length ? (
                <NativeSelect
                  value={model}
                  onChange={(e) => onModel(e.target.value)}
                >
                  <option value="">
                    {defaultName}
                    {list?.defaultId ? ` (${list.defaultId})` : ""}
                  </option>
                  {model && !models.some((m) => m.id === model) && (
                    <option value={model}>{model}</option>
                  )}
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <Input
                  value={model}
                  placeholder={defaultName}
                  onChange={(e) => onModel(e.target.value)}
                />
              )}
            </Field>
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
                value={settings.command ?? ""}
                placeholder={a.id === "custom" ? "my-agent" : "default"}
                onChange={(e) => onSettings({ command: e.target.value })}
              />
            </Field>
            <Field label="Arguments (optional)" hint="Space-separated.">
              <Input
                className="font-mono"
                value={(settings.args ?? []).join(" ")}
                placeholder="--acp"
                onChange={(e) =>
                  onSettings({ args: e.target.value.split(" ") })
                }
              />
            </Field>
          </div>
        </>
      )}
    </div>
  );
}

function ApiConnectionRow({
  c,
  index,
  s,
  apiKey,
  onChange,
  onKey,
  flush,
  isDefault,
  onUseDefault,
  onEnabled,
  onRemove,
}: {
  c: ApiConnection;
  index: number;
  s: SettingsView;
  apiKey: string;
  onChange: (patch: Partial<ApiConnection>) => void;
  onKey: (key: string) => void;
  flush: () => Promise<void>;
  isDefault: boolean;
  onUseDefault: () => void;
  /** A connection is switched on by its first successful test and off by the switch. */
  onEnabled: (on: boolean) => void;
  onRemove: () => void;
}) {
  const { check, checking, run } = useEngineCheck(`api:${c.id}`, flush);
  const on = c.enabled !== false;
  useEffect(() => {
    if (check?.ok && !on) {
      onEnabled(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check]);
  const models = check?.ok ? check.models.map((m) => m.id) : undefined;
  const preset = s.apiPresets[c.preset];
  const listId = `api-models-${index}`;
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
      <Label className="cursor-pointer font-normal">
        <Switch
          checked={on}
          disabled={isDefault}
          title={
            isDefault
              ? "The default engine cannot be switched off: pick another default first."
              : undefined
          }
          onCheckedChange={(next) => {
            if (!next) {
              onEnabled(false);
            } else if (!checking) {
              void run();
            }
          }}
        />
        <span className="font-medium">{c.name || c.id}</span>
        {!on && (
          <span className="text-xs text-muted-foreground">
            switched on once the connection works: fill in the endpoint and
            the key, then test it
          </span>
        )}
      </Label>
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
            check?.ok
              ? `${check.models.length} model${check.models.length === 1 ? "" : "s"} found. Pick one from the list or type the name.`
              : "Test the connection to list the models."
          }
          className="sm:col-span-2"
        >
          <Input
            value={c.model}
            list={listId}
            placeholder={preset?.model || "model name"}
            onChange={(e) => onChange({ model: e.target.value })}
          />
          <datalist id={listId}>
            {models?.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </Field>
        <Field
          label="API key"
          hint={
            apiKey === MASK
              ? "A key is stored. Clear the field to delete it."
              : apiKey
                ? "Saved when you leave the field or test the connection."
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
      <EngineConnection
        check={check}
        checking={checking}
        onTest={run}
        isDefault={isDefault}
        onUseDefault={onUseDefault}
        needsHint="Check the API key above (and the auth header)."
      />
      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          disabled={isDefault}
          title={isDefault ? "The default engine cannot be removed." : undefined}
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          onClick={onRemove}
        >
          <Trash2Icon /> Remove
        </Button>
      </div>
    </div>
  );
}

export function EngineSection({
  s,
  setS,
  apiKeys,
  setApiKeys,
  acpKeys,
  setAcpKeys,
  flush,
}: {
  s: SettingsView;
  setS: (s: SettingsView) => void;
  apiKeys: string[];
  setApiKeys: (keys: string[]) => void;
  acpKeys: Record<string, string>;
  setAcpKeys: (keys: Record<string, string>) => void;
  /** Saves the pending settings now, so a connection test sees the key just typed. */
  flush: () => Promise<void>;
}) {
  const engine = s.engine;
  const apis = engine.apis ?? [];
  const setEngine = (patch: Partial<EngineSettings>): void =>
    setS({ ...s, engine: { ...engine, ...patch } });
  const agent = (id: AcpAgentId): AcpAgentSettings => engine.acp?.[id] ?? {};
  const enabled = (id: AcpAgentId): boolean =>
    id === "copilot"
      ? engine.acp?.copilot?.enabled !== false
      : !!engine.acp?.[id]?.enabled;
  const setAgent = (id: AcpAgentId, patch: Partial<AcpAgentSettings>): void =>
    setEngine({ acp: { ...engine.acp, [id]: { ...agent(id), ...patch } } });
  const toggle = (id: AcpAgentId, on: boolean): void =>
    setEngine({
      acp: { ...engine.acp, [id]: { ...agent(id), enabled: on } },
      coder: !on && engine.coder === id ? undefined : engine.coder,
    });
  const agents = s.acpAgents.filter((a) => enabled(a.id));
  const label = (id: string): string =>
    s.engines.find((e) => e.id === id)?.label ?? id;
  const choices = [
    ...agents.map((a) => ({ id: a.id as string, label: a.label })),
    ...apis
      .filter((c) => c.id && c.enabled !== false)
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
          // Switched on by its first successful connection test.
          enabled: false,
        },
      ],
    });
    setApiKeys([...apiKeys, ""]);
  };
  const removeApi = (i: number): void => {
    setEngine({ apis: apis.filter((_, j) => j !== i) });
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
            hint="Every AI feature (chat, investigations, automations, monitoring, implement and review runs) uses this engine and shows its models."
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
            label="Coding agent (when the default is an API connection)"
            hint="Implement, review, test and tasking runs need a shell and the repository files. They run on the default engine when it is an agent; an API connection cannot, so with one as default they use this agent."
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
              <option value="">None</option>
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
          <AgentCard
            key={a.id}
            a={a}
            on={enabled(a.id)}
            listed={s.engines.some((e) => e.id === a.id)}
            settings={agent(a.id)}
            model={
              a.id === "copilot"
                ? (engine.copilotModel ?? "")
                : (agent(a.id).model ?? "")
            }
            onModel={(model) =>
              a.id === "copilot"
                ? setEngine({ copilotModel: model || undefined })
                : setAgent(a.id, { model })
            }
            onSettings={(patch) => setAgent(a.id, patch)}
            onToggle={(on) => toggle(a.id, on)}
            apiKey={acpKeys[a.id] ?? ""}
            onApiKey={(key) => setAcpKeys({ ...acpKeys, [a.id]: key })}
            flush={flush}
            isDefault={engine.default === a.id}
            onUseDefault={() => setEngine({ default: a.id })}
          />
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
            flush={flush}
            isDefault={engine.default === `api:${c.id}`}
            onUseDefault={() => setEngine({ default: `api:${c.id}` })}
            onEnabled={(on) => setApi(i, { enabled: on })}
            onRemove={() => removeApi(i)}
          />
        ))}
      </CardContent>
    </Card>
  );
}
