import {
  CircleAlertIcon,
  DownloadIcon,
  EllipsisIcon,
  FileInputIcon,
  FileUpIcon,
  InfoIcon,
  LogInIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  RefreshCwIcon,
  ServerIcon,
  Trash2Icon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { EmptyState, Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { del, get, post, put, timeAgo, useEvents, useLoad } from "../api";
import type {
  CatalogEntry,
  McpServerConfig,
  McpState,
  McpStatus,
  McpTool,
} from "../types";

const ENV_TAGS = ["none", "local", "dev", "stg", "prd"];

const STATE_VARIANTS: Record<McpState, BadgeVariant> = {
  connected: "success",
  failed: "destructive",
  "needs-auth": "warning",
  connecting: "info",
  disabled: "secondary",
};

/** The server waits for one of the app's own sign-ins (GitHub, Windows), not for its own OAuth; older builds said "Sign-ins page". */
const needsAppSignIn = (error?: string): boolean =>
  !!error && /Settings > Accounts|Sign-ins page/.test(error);

function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function CheckField({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Label className="cursor-pointer font-normal">
      <Checkbox
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
      />{" "}
      {children}
    </Label>
  );
}

function KeyValues({
  value,
  onChange,
  label,
}: {
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  label: string;
}) {
  const rows = Object.entries(value);
  const set = (i: number, k: string, v: string): void => {
    const next = rows.slice();
    next[i] = [k, v];
    onChange(Object.fromEntries(next));
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          {label}
        </span>
        <Button
          variant="outline"
          size="xs"
          onClick={() => onChange({ ...value, "": "" })}
        >
          <PlusIcon /> Add
        </Button>
      </div>
      {rows.map(([k, v], i) => (
        <div className="flex gap-2" key={i}>
          <Input
            className="w-1/3 font-mono"
            value={k}
            placeholder="NAME"
            onChange={(e) => set(i, e.target.value, v)}
          />
          <Input
            value={v}
            placeholder="value or ${env:X}"
            type={
              /token|secret|password|key|authorization/i.test(k)
                ? "password"
                : "text"
            }
            onChange={(e) => set(i, k, e.target.value)}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="remove"
            className="text-muted-foreground hover:text-destructive"
            onClick={() =>
              onChange(Object.fromEntries(rows.filter((_, j) => j !== i)))
            }
          >
            <XIcon />
          </Button>
        </div>
      ))}
    </div>
  );
}

/** Add or reconfigure a server: command/URL, environment, headers and policy. */
export function McpEditor({
  initial,
  isNew,
  onDone,
}: {
  initial: McpServerConfig;
  isNew: boolean;
  onDone: () => void;
}) {
  const [cfg, setCfg] = useState<McpServerConfig>(initial);
  const [argsText, setArgsText] = useState((initial.args ?? []).join("\n"));
  const [error, setError] = useState<string>();
  const set = (patch: Partial<McpServerConfig>): void =>
    setCfg({ ...cfg, ...patch });
  const save = async (): Promise<void> => {
    const body = {
      ...cfg,
      args: argsText
        .split("\n")
        .map((a) => a.trim())
        .filter(Boolean),
    };
    try {
      if (isNew) {
        await post("/api/mcp", body);
      } else {
        await put(`/api/mcp/${initial.name}`, body);
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {isNew ? "Add a server" : `Reconfigure ${initial.name}`}
        </CardTitle>
        <CardDescription>
          Command or URL, environment, headers and tool policy.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input
              value={cfg.name}
              onChange={(e) => set({ name: e.target.value.toLowerCase() })}
            />
          </Field>
          <Field label="Title">
            <Input
              value={cfg.title ?? ""}
              onChange={(e) => set({ title: e.target.value })}
            />
          </Field>
          <Field label="Transport">
            <NativeSelect
              value={cfg.transport}
              onChange={(e) =>
                set({
                  transport: e.target.value as McpServerConfig["transport"],
                })
              }
            >
              <option value="stdio">stdio (local process)</option>
              <option value="http">http (streamable)</option>
              <option value="sse">sse (legacy)</option>
            </NativeSelect>
          </Field>
          <Field label="Environment">
            <NativeSelect
              value={cfg.envTag}
              onChange={(e) =>
                set({ envTag: e.target.value as McpServerConfig["envTag"] })
              }
            >
              {ENV_TAGS.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </NativeSelect>
          </Field>
        </div>
        {cfg.transport === "stdio" ? (
          <>
            <Field label="Command">
              <Input
                className="font-mono"
                value={cfg.command ?? ""}
                placeholder="npx, node, uvx, python3, ..."
                onChange={(e) => set({ command: e.target.value })}
              />
            </Field>
            <Field label="Arguments (one per line)">
              <Textarea
                className="font-mono"
                rows={3}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
              />
            </Field>
            <KeyValues
              label="Environment variables"
              value={cfg.env}
              onChange={(env) => set({ env })}
            />
          </>
        ) : (
          <>
            <Field label="URL">
              <Input
                className="font-mono"
                value={cfg.url ?? ""}
                onChange={(e) => set({ url: e.target.value })}
              />
            </Field>
            <KeyValues
              label="Headers"
              value={cfg.headers}
              onChange={(headers) => set({ headers })}
            />
            <div className="flex flex-wrap gap-x-6 gap-y-3">
              <CheckField
                checked={cfg.oauth}
                onChange={(oauth) => set({ oauth })}
              >
                Sign in with OAuth when asked
              </CheckField>
              <CheckField
                checked={!!cfg.useGithubAuth}
                onChange={(useGithubAuth) => set({ useGithubAuth })}
              >
                Send my GitHub sign-in token
              </CheckField>
            </div>
          </>
        )}
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          <CheckField
            checked={cfg.readOnly}
            onChange={(readOnly) => set({ readOnly })}
          >
            Read-only (hide and block write tools, only SELECT queries)
          </CheckField>
          <Label className="cursor-pointer font-normal">
            <Switch
              checked={cfg.enabled}
              onCheckedChange={(enabled) => set({ enabled })}
            />{" "}
            Enabled
          </Label>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Always allow tools (comma separated)">
            <Input
              value={cfg.toolAllow.join(", ")}
              onChange={(e) =>
                set({
                  toolAllow: e.target.value
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </Field>
          <Field label="Never expose tools (comma separated)">
            <Input
              value={cfg.toolDeny.join(", ")}
              onChange={(e) =>
                set({
                  toolDeny: e.target.value
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </Field>
        </div>
        <p className="text-xs text-muted-foreground">
          Values support <code>${"{env:NAME}"}</code>, <code>${"{data}"}</code>,{" "}
          <code>${"{userHome}"}</code>, <code>${"{signin:windows.user}"}</code>.
          Secret values are stored encrypted and shown masked.
        </p>
        {error && <ErrorAlert>{error}</ErrorAlert>}
      </CardContent>
      <CardFooter className="gap-2">
        <Button onClick={() => void save()}>Save and connect</Button>
        <Button variant="outline" onClick={onDone}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}

function CatalogForm({
  entry,
  onDone,
}: {
  entry: CatalogEntry;
  onDone: () => void;
}) {
  const [name, setName] = useState(entry.defaultName);
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(entry.fields.map((f) => [f.key, f.default ?? ""])),
  );
  const [error, setError] = useState<string>();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Add {entry.title}</CardTitle>
        <CardDescription>{entry.description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
            />
          </Field>
          {entry.fields.map((f) => (
            <Field key={f.key} label={`${f.label}${f.required ? " *" : ""}`}>
              {f.options ? (
                <NativeSelect
                  value={values[f.key]}
                  onChange={(e) =>
                    setValues({ ...values, [f.key]: e.target.value })
                  }
                >
                  {f.options.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </NativeSelect>
              ) : (
                <Input
                  type={f.secret ? "password" : "text"}
                  value={values[f.key]}
                  placeholder={f.help}
                  onChange={(e) =>
                    setValues({ ...values, [f.key]: e.target.value })
                  }
                />
              )}
            </Field>
          ))}
        </div>
        {error && <ErrorAlert>{error}</ErrorAlert>}
      </CardContent>
      <CardFooter className="gap-2">
        <Button
          onClick={() =>
            void post("/api/mcp/from-catalog", {
              catalogId: entry.id,
              name,
              values,
            })
              .then(onDone)
              .catch((e: Error) => setError(e.message))
          }
        >
          Add server
        </Button>
        <Button variant="outline" onClick={onDone}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}

function ImportForm({
  files,
  onDone,
}: {
  files: string[];
  onDone: () => void;
}) {
  const [text, setText] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [result, setResult] = useState<{
    added: string[];
    skipped: string[];
    warnings: string[];
  }>();
  const [error, setError] = useState<string>();
  const run = (
    p: Promise<{ added: string[]; skipped: string[]; warnings: string[] }>,
  ): void => {
    setError(undefined);
    p.then(setResult).catch((e: Error) => setError(e.message));
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Import config</CardTitle>
        <CardDescription>
          Paste or choose a Orrery export, a Copilot CLI{" "}
          <code>~/.copilot/mcp-config.json</code> or a VS Code{" "}
          <code>mcp.json</code>. Windows paths of known servers (PostgreSQL, SQL
          Server, npx) are converted automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Button variant="outline" size="xs" asChild>
            <label className="cursor-pointer">
              <FileUpIcon /> Import a file...
              <input
                type="file"
                accept=".json,.jsonc,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) {
                    run(
                      file
                        .text()
                        .then((t) =>
                          post("/api/mcp-import", { text: t, overwrite }),
                        ),
                    );
                  }
                }}
              />
            </label>
          </Button>
          {files.length > 0 && (
            <span className="text-muted-foreground">Mounted files:</span>
          )}
          {files.map((f) => (
            <Button
              key={f}
              variant="outline"
              size="xs"
              onClick={() =>
                run(post("/api/setup/import-file", { file: f, overwrite }))
              }
            >
              <FileInputIcon /> Import {f}
            </Button>
          ))}
        </div>
        <Textarea
          className="font-mono"
          rows={10}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder='{ "mcpServers": { ... } }'
        />
        <CheckField checked={overwrite} onChange={setOverwrite}>
          Replace servers with the same name
        </CheckField>
        {error && <ErrorAlert>{error}</ErrorAlert>}
        {result && (
          <Alert variant="info">
            <InfoIcon />
            <AlertDescription>
              <div>Added: {result.added.join(", ") || "none"}</div>
              {result.skipped.length > 0 && (
                <div>Skipped (already exist): {result.skipped.join(", ")}</div>
              )}
              {result.warnings.map((w, i) => (
                <div key={i} className="text-amber-700 dark:text-amber-300">
                  {w}
                </div>
              ))}
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button
          disabled={!text.trim()}
          onClick={() => run(post("/api/mcp-import", { text, overwrite }))}
        >
          Import
        </Button>
        <Button variant="outline" onClick={onDone}>
          Close
        </Button>
      </CardFooter>
    </Card>
  );
}

function ServerDetail({
  name,
  onEdit,
}: {
  name: string;
  onEdit: (cfg: McpServerConfig) => void;
}) {
  const detail = useLoad<{
    config: McpServerConfig;
    status: McpStatus;
    tools: McpTool[];
    logs: string[];
  }>(`/api/mcp/${name}`, [name]);
  const [tool, setTool] = useState("");
  const [args, setArgs] = useState("{}");
  const [output, setOutput] = useState<string>();
  useEvents("mcp", (e) => {
    if ((e.data as McpStatus)?.name === name) {
      detail.reload();
    }
  });
  const d = detail.data;
  if (!d) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 text-sm text-muted-foreground">
          {!detail.error && <Spinner />} {detail.error ?? "Loading..."}
        </CardContent>
      </Card>
    );
  }
  const call = async (): Promise<void> => {
    try {
      const r = await post<{
        content?: { type: string; text?: string }[];
        isError?: boolean;
      }>(`/api/mcp/${name}/call`, { tool, args: JSON.parse(args || "{}") });
      setOutput(
        `${r.isError ? "ERROR\n" : ""}${(r.content ?? []).map((c) => c.text ?? `[${c.type}]`).join("\n")}`,
      );
    } catch (e) {
      setOutput((e as Error).message);
    }
  };
  return (
    <Card className="xl:sticky xl:top-4">
      <CardHeader>
        <CardTitle>{d.config.title ?? name}</CardTitle>
        <CardDescription className="break-all font-mono text-xs">
          {d.config.transport === "stdio"
            ? `${d.config.command} ${(d.config.args ?? []).join(" ")}`
            : d.config.url}
        </CardDescription>
        <CardAction>
          <Button size="sm" variant="outline" onClick={() => onEdit(d.config)}>
            <PencilIcon /> Reconfigure
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {d.status.error && (
          <pre className="whitespace-pre-wrap rounded-lg border border-destructive/40 bg-destructive/5 p-3 font-mono text-xs text-destructive">
            {d.status.error}
          </pre>
        )}
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-semibold">
            Tools ({d.tools.filter((t) => t.visible).length} exposed
            {d.tools.some((t) => !t.visible)
              ? `, ${d.tools.filter((t) => !t.visible).length} hidden by policy`
              : ""}
            )
          </h4>
          <div className="max-h-72 overflow-auto rounded-lg border">
            {d.tools.map((t) => (
              <div
                key={t.name}
                className={cn(
                  "cursor-pointer border-b px-3 py-2 text-xs last:border-b-0 hover:bg-muted/50",
                  tool === t.name && "bg-muted",
                  !t.visible && "opacity-50 line-through",
                )}
                onClick={() => setTool(t.name)}
                title={t.description}
              >
                <span className="font-mono font-semibold">{t.name}</span>{" "}
                <span className="text-muted-foreground">
                  {(t.description ?? "").slice(0, 140)}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-semibold">Try a tool</h4>
          <div className="flex flex-wrap gap-2">
            <NativeSelect
              className="w-48"
              value={tool}
              onChange={(e) => setTool(e.target.value)}
            >
              <option value="">Pick a tool</option>
              {d.tools
                .filter((t) => t.visible)
                .map((t) => (
                  <option key={t.name}>{t.name}</option>
                ))}
            </NativeSelect>
            <Input
              className="min-w-40 flex-1 font-mono"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder='{"arg": "value"}'
            />
            <Button disabled={!tool} onClick={() => void call()}>
              <PlayIcon /> Call
            </Button>
          </div>
        </div>
        {output && (
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border bg-code p-3 font-mono text-xs">
            {output}
          </pre>
        )}
        {d.logs.length > 0 && (
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              Server log (stderr)
            </summary>
            <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border bg-code p-3 font-mono text-xs">
              {d.logs.join("\n")}
            </pre>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

const EMPTY: McpServerConfig = {
  name: "",
  transport: "stdio",
  env: {},
  headers: {},
  envTag: "none",
  readOnly: false,
  toolAllow: [],
  toolDeny: [],
  oauth: false,
  enabled: true,
  args: [],
};

export function McpServersPage() {
  const list = useLoad<McpStatus[]>("/api/mcp");
  const catalog = useLoad<CatalogEntry[]>("/api/mcp-catalog");
  const files = useLoad<{ importFiles: string[] }>("/api/setup/state");
  const [mode, setMode] = useState<
    | { type: "none" }
    | { type: "edit"; cfg: McpServerConfig; isNew: boolean }
    | { type: "catalog"; entry: CatalogEntry }
    | { type: "import" }
  >({ type: "none" });
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState<string>();
  useEvents("mcp", () => list.reload());

  useEffect(() => {
    if (!selected && list.data?.length) {
      setSelected(list.data[0].name);
    }
  }, [list.data, selected]);

  const signIn = async (name: string): Promise<void> => {
    try {
      const { url } = await post<{ url: string }>(
        `/api/mcp/${name}/oauth/start`,
      );
      if (url) {
        window.open(url, "_blank", "noopener");
        setMessage(
          "Finish the sign-in in the new tab; the server connects automatically.",
        );
      }
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  const done = (): void => {
    setMode({ type: "none" });
    list.reload();
  };
  const exportServers = async (): Promise<void> => {
    const data = await get<unknown>("/api/mcp-export");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    );
    a.download = "orrery-mcp-servers.json";
    a.click();
    URL.revokeObjectURL(a.href);
    setMessage(
      "Exported. Secret values (tokens, passwords, keys) are left out: whoever imports the file fills them in.",
    );
  };

  return (
    <div className="page">
      <PageHeader
        title="MCP servers"
        description="Databases, logs, wikis, source control, work trackers... the tools your agents can use, with per-environment tags and read-only policies."
        actions={
          <>
            <NativeSelect
              className="w-56"
              value=""
              onChange={(e) => {
                const entry = catalog.data?.find(
                  (c) => c.id === e.target.value,
                );
                if (entry) {
                  setMode({ type: "catalog", entry });
                }
              }}
            >
              <option value="">+ Add from catalog...</option>
              {catalog.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </NativeSelect>
            <Button
              variant="outline"
              onClick={() => setMode({ type: "edit", cfg: EMPTY, isNew: true })}
            >
              <PlusIcon /> Custom server
            </Button>
            <Button
              variant="outline"
              onClick={() => setMode({ type: "import" })}
            >
              <FileInputIcon /> Import config
            </Button>
            <Button
              variant="outline"
              disabled={!list.data?.length}
              onClick={() =>
                void exportServers().catch((e: Error) => setMessage(e.message))
              }
            >
              <DownloadIcon /> Export
            </Button>
          </>
        }
      />
      {message && (
        <Alert variant="info">
          <InfoIcon />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
      {mode.type === "edit" && (
        <McpEditor initial={mode.cfg} isNew={mode.isNew} onDone={done} />
      )}
      {mode.type === "catalog" && (
        <CatalogForm entry={mode.entry} onDone={done} />
      )}
      {mode.type === "import" && (
        <ImportForm files={files.data?.importFiles ?? []} onDone={done} />
      )}
      {list.data?.length === 0 ? (
        <EmptyState
          icon={<ServerIcon />}
          title="No servers yet"
          description="Import your Copilot/VS Code config or add one from the catalog."
        />
      ) : (
        <div className="split">
          <Card className="py-0">
            <Table className="text-sm">
              <TableHeader>
                <TableRow>
                  <TableHead>Server</TableHead>
                  <TableHead>Env</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Tools</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data?.map((s) => (
                  <TableRow
                    key={s.name}
                    data-state={selected === s.name ? "selected" : undefined}
                    className="cursor-pointer"
                    onClick={() => setSelected(s.name)}
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{s.name}</span>
                        {s.readOnly && (
                          <Badge variant="secondary">read-only</Badge>
                        )}
                      </div>
                      {s.title !== s.name && (
                        <div className="text-xs text-muted-foreground">
                          {s.title}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className={`env-${s.envTag}`}>
                        {s.envTag}
                      </Badge>
                    </TableCell>
                    <TableCell title={s.error} className="max-w-56">
                      <Badge variant={STATE_VARIANTS[s.state]}>{s.state}</Badge>
                      {s.state === "connected" && (
                        <div className="mt-1 text-xs text-muted-foreground">
                          {timeAgo(s.connectedAt)}
                        </div>
                      )}
                      {s.error && s.state !== "connected" && (
                        <div className="mt-1 truncate text-xs text-destructive">
                          {s.error.split("\n")[0]}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {s.toolCount}
                    </TableCell>
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">
                        {s.state === "needs-auth" &&
                          needsAppSignIn(s.error) && (
                            <Button
                              size="xs"
                              onClick={() =>
                                (window.location.hash = "/settings/accounts")
                              }
                            >
                              <LogInIcon /> Sign in
                            </Button>
                          )}
                        {s.state === "needs-auth" &&
                          s.transport !== "stdio" &&
                          !needsAppSignIn(s.error) && (
                            <Button
                              size="xs"
                              onClick={() => void signIn(s.name)}
                            >
                              <LogInIcon /> Sign in
                            </Button>
                          )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Actions for ${s.name}`}
                            >
                              <EllipsisIcon />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onSelect={() =>
                                void post(`/api/mcp/${s.name}/reconnect`).catch(
                                  () => undefined,
                                )
                              }
                            >
                              <RefreshCwIcon /> Reconnect
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() =>
                                void get<{ config: McpServerConfig }>(
                                  `/api/mcp/${s.name}`,
                                ).then((d) =>
                                  setMode({
                                    type: "edit",
                                    cfg: d.config,
                                    isNew: false,
                                  }),
                                )
                              }
                            >
                              <WrenchIcon /> Edit
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() =>
                                void post(`/api/mcp/${s.name}/enabled`, {
                                  enabled: !s.enabled,
                                })
                              }
                            >
                              <PowerIcon /> {s.enabled ? "Disable" : "Enable"}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => {
                                if (confirm(`Remove ${s.name}?`)) {
                                  void del(`/api/mcp/${s.name}`).then(() =>
                                    list.reload(),
                                  );
                                }
                              }}
                            >
                              <Trash2Icon /> Remove
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {!list.data && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-muted-foreground">
                      {list.error ?? "Loading..."}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Card>
          {selected && list.data?.some((s) => s.name === selected) && (
            <ServerDetail
              name={selected}
              onEdit={(cfg) => setMode({ type: "edit", cfg, isNew: false })}
            />
          )}
        </div>
      )}
    </div>
  );
}
