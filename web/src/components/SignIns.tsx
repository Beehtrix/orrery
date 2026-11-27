import {
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  LogInIcon,
  LogOutIcon,
  SaveIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Field } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { post, useEvents, useLoad } from "../api";
import type { AwsSignIn, ConsoleState, SignInStatus } from "../types";

function StatusDot({ state }: { state: "ok" | "warn" | "off" }) {
  return (
    <span
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        state === "ok"
          ? "bg-emerald-500"
          : state === "warn"
            ? "bg-amber-500"
            : "bg-muted-foreground/50",
      )}
    />
  );
}

function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function ConsoleView({
  state,
  onClose,
}: {
  state: ConsoleState;
  onClose: () => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        {state.url && state.code && !state.done && (
          <div className="flex flex-col gap-2 rounded-lg border bg-muted/40 p-4 text-sm">
            <div>
              1. Open{" "}
              <a
                href={state.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium underline underline-offset-4"
              >
                {state.url} <ExternalLinkIcon className="size-3" />
              </a>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              2. Enter the code{" "}
              <code className="rounded-md border bg-code px-2 py-0.5 font-mono text-base font-semibold tracking-widest">
                {state.code}
              </code>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void navigator.clipboard?.writeText(state.code!)}
              >
                <CopyIcon /> Copy
              </Button>
            </div>
          </div>
        )}
        <pre className="console-out">
          {state.lines.join("\n") || "Starting..."}
        </pre>
        <div className="flex gap-2">
          {!state.done && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void post(`/api/consoles/${state.id}/cancel`)}
            >
              <XIcon /> Cancel
            </Button>
          )}
          {state.done && (
            <Button size="sm" onClick={onClose}>
              {state.ok ? "Done" : "Close"}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/** GitHub, Azure, AWS and Windows sign-ins, the same identities VS Code and its extensions use. */
export function SignIns({ onChange }: { onChange?: () => void }) {
  const status = useLoad<SignInStatus>("/api/signins");
  const [consoleState, setConsoleState] = useState<ConsoleState>();
  const [tenant, setTenant] = useState("");
  const [token, setToken] = useState("");
  const [win, setWin] = useState({
    domain: "",
    realm: "",
    user: "",
    password: "",
  });
  const [aws, setAws] = useState({
    mode: "keys" as AwsSignIn["mode"],
    region: "",
    accessKeyId: "",
    secretAccessKey: "",
    sessionToken: "",
    ssoStartUrl: "",
    ssoRegion: "",
    accountId: "",
    roleName: "",
  });
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const awsStatus = status.data?.aws;
  useEffect(() => {
    if (awsStatus?.mode) {
      setAws((a) => ({
        ...a,
        mode: awsStatus.mode ?? a.mode,
        region: a.region || awsStatus.region || "",
      }));
    }
  }, [awsStatus?.mode, awsStatus?.region]);

  useEvents(
    consoleState ? `console:${consoleState.id}` : "console:none",
    (e) => {
      const s = e.data as ConsoleState;
      setConsoleState(s);
      if (s.done) {
        status.reload();
        onChange?.();
      }
    },
  );

  const start = async (kind: string): Promise<void> => {
    setMessage(undefined);
    try {
      setConsoleState(
        await post<ConsoleState>(
          `/api/signins/${kind}/start`,
          kind === "azure" && tenant ? { tenant } : {},
        ),
      );
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  const act = async (
    fn: () => Promise<unknown>,
    ok?: string,
  ): Promise<void> => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = (await fn()) as { message?: string } | undefined;
      setMessage(r?.message ?? ok);
      status.reload();
      onChange?.();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const s = status.data;
  const awsReady =
    !!aws.region &&
    (aws.mode === "keys"
      ? !!aws.accessKeyId
      : !!aws.ssoStartUrl && !!aws.accountId && !!aws.roleName);
  const saveAws = (): Promise<unknown> =>
    post(
      "/api/signins/aws",
      aws.mode === "keys"
        ? {
            mode: "keys",
            region: aws.region,
            accessKeyId: aws.accessKeyId,
            secretAccessKey: aws.secretAccessKey || undefined,
            sessionToken: aws.sessionToken || undefined,
          }
        : {
            mode: "sso",
            region: aws.region,
            ssoStartUrl: aws.ssoStartUrl,
            ssoRegion: aws.ssoRegion || undefined,
            accountId: aws.accountId,
            roleName: aws.roleName,
          },
    );
  return (
    <div className="@container flex flex-col gap-4">
      {status.loading && !s && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> Checking sign-ins...
        </div>
      )}
      {consoleState && (
        <ConsoleView
          state={consoleState}
          onClose={() => setConsoleState(undefined)}
        />
      )}
      <div className="grid gap-4 @2xl:grid-cols-2 @5xl:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StatusDot state={s?.github.signedIn ? "ok" : "off"} /> GitHub
              &amp; Copilot
            </CardTitle>
            <CardDescription>
              Copilot CLI agents, the GitHub MCP server and git over https use
              this sign-in.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-3 text-sm">
            {s?.github.signedIn ? (
              <div>
                Signed in as{" "}
                <span className="font-semibold">{s.github.user}</span>
              </div>
            ) : s?.github.error ? (
              <ErrorAlert>{s.github.error}</ErrorAlert>
            ) : null}
            <details className="group">
              <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                Use a token instead
              </summary>
              <div className="mt-2 flex gap-2">
                <Input
                  type="password"
                  placeholder="Fine-grained PAT with Copilot Requests"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
                <Button
                  variant="secondary"
                  disabled={!token || busy}
                  onClick={() =>
                    void act(
                      () => post("/api/signins/github/token", { token }),
                      "Token saved",
                    )
                  }
                >
                  <SaveIcon /> Save
                </Button>
              </div>
            </details>
          </CardContent>
          <CardFooter className="flex-wrap gap-2">
            <Button
              disabled={!!consoleState && !consoleState.done}
              onClick={() => void start("github")}
            >
              <LogInIcon />{" "}
              {s?.github.signedIn ? "Sign in again" : "Sign in with GitHub"}
            </Button>
            {s?.github.signedIn && (
              <Button
                variant="outline"
                onClick={() =>
                  void act(() => post("/api/signins/github/signout"))
                }
              >
                <LogOutIcon /> Sign out
              </Button>
            )}
          </CardFooter>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StatusDot state={s?.azure.signedIn ? "ok" : "off"} /> Microsoft /
              Azure
            </CardTitle>
            <CardDescription>
              Azure DevOps, Azure and PostgreSQL (Entra ID) MCP servers use this
              sign-in (az login).
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-3 text-sm">
            {s?.azure.signedIn ? (
              <div>
                Signed in as{" "}
                <span className="font-semibold">{s.azure.user}</span>{" "}
                <span className="text-xs text-muted-foreground">
                  ({s.azure.subscription})
                </span>
              </div>
            ) : s?.azure.error ? (
              <ErrorAlert>{s.azure.error}</ErrorAlert>
            ) : null}
            <Field label="Tenant">
              <Input
                placeholder="Tenant (optional)"
                value={tenant}
                onChange={(e) => setTenant(e.target.value)}
              />
            </Field>
          </CardContent>
          <CardFooter className="flex-wrap gap-2">
            <Button
              disabled={!!consoleState && !consoleState.done}
              onClick={() => void start("azure")}
            >
              <LogInIcon />{" "}
              {s?.azure.signedIn ? "Sign in again" : "Sign in with Microsoft"}
            </Button>
            {s?.azure.signedIn && (
              <Button
                variant="outline"
                onClick={() =>
                  void act(() => post("/api/signins/azure/signout"))
                }
              >
                <LogOutIcon /> Sign out
              </Button>
            )}
          </CardFooter>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StatusDot
                state={
                  awsStatus?.signedIn ? "ok" : awsStatus?.mode ? "warn" : "off"
                }
              />{" "}
              AWS
            </CardTitle>
            <CardDescription>
              The AWS CLI, agents and AWS MCP servers use this profile. Access
              keys, or IAM Identity Center (SSO) with a device code.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-3 text-sm">
            {awsStatus?.signedIn ? (
              <div className="flex flex-col gap-0.5">
                <div>
                  Account{" "}
                  <span className="font-semibold">{awsStatus.account}</span>{" "}
                  <span className="text-xs text-muted-foreground">
                    ({awsStatus.region},{" "}
                    {awsStatus.mode === "sso" ? "SSO" : "access keys"})
                  </span>
                </div>
                {awsStatus.arn && (
                  <div
                    className="truncate font-mono text-xs text-muted-foreground"
                    title={awsStatus.arn}
                  >
                    {awsStatus.arn}
                  </div>
                )}
              </div>
            ) : awsStatus?.error ? (
              <ErrorAlert>{awsStatus.error}</ErrorAlert>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Mode">
                <NativeSelect
                  value={aws.mode}
                  onChange={(e) =>
                    setAws({
                      ...aws,
                      mode: e.target.value as AwsSignIn["mode"],
                    })
                  }
                >
                  <option value="keys">Access keys</option>
                  <option value="sso">IAM Identity Center (SSO)</option>
                </NativeSelect>
              </Field>
              <Field label="Region">
                <Input
                  placeholder="us-east-1"
                  value={aws.region}
                  onChange={(e) =>
                    setAws({ ...aws, region: e.target.value.trim() })
                  }
                />
              </Field>
              {aws.mode === "keys" ? (
                <>
                  <Field label="Access key id">
                    <Input
                      placeholder="AKIA..."
                      value={aws.accessKeyId}
                      onChange={(e) =>
                        setAws({ ...aws, accessKeyId: e.target.value.trim() })
                      }
                    />
                  </Field>
                  <Field label="Secret access key">
                    <Input
                      type="password"
                      autoComplete="new-password"
                      placeholder={
                        awsStatus?.mode === "keys"
                          ? "Keep the stored one"
                          : "Secret access key"
                      }
                      value={aws.secretAccessKey}
                      onChange={(e) =>
                        setAws({ ...aws, secretAccessKey: e.target.value })
                      }
                    />
                  </Field>
                  <Field
                    label="Session token (optional)"
                    className="col-span-2"
                  >
                    <Input
                      type="password"
                      autoComplete="new-password"
                      placeholder="For temporary credentials"
                      value={aws.sessionToken}
                      onChange={(e) =>
                        setAws({ ...aws, sessionToken: e.target.value })
                      }
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Start URL" className="col-span-2">
                    <Input
                      placeholder="https://my-org.awsapps.com/start"
                      value={aws.ssoStartUrl}
                      onChange={(e) =>
                        setAws({ ...aws, ssoStartUrl: e.target.value.trim() })
                      }
                    />
                  </Field>
                  <Field label="SSO region (optional)">
                    <Input
                      placeholder="Same as region"
                      value={aws.ssoRegion}
                      onChange={(e) =>
                        setAws({ ...aws, ssoRegion: e.target.value.trim() })
                      }
                    />
                  </Field>
                  <Field label="Account id">
                    <Input
                      placeholder="123456789012"
                      value={aws.accountId}
                      onChange={(e) =>
                        setAws({ ...aws, accountId: e.target.value.trim() })
                      }
                    />
                  </Field>
                  <Field label="Role name" className="col-span-2">
                    <Input
                      placeholder="ReadOnlyAccess"
                      value={aws.roleName}
                      onChange={(e) =>
                        setAws({ ...aws, roleName: e.target.value.trim() })
                      }
                    />
                  </Field>
                </>
              )}
            </div>
          </CardContent>
          <CardFooter className="flex-wrap gap-2">
            <Button
              variant={aws.mode === "sso" ? "secondary" : "default"}
              disabled={!awsReady || busy}
              onClick={() => void act(saveAws, "AWS sign-in saved")}
            >
              <SaveIcon /> Save
            </Button>
            {aws.mode === "sso" && (
              <Button
                disabled={
                  awsStatus?.mode !== "sso" ||
                  (!!consoleState && !consoleState.done)
                }
                title={
                  awsStatus?.mode !== "sso"
                    ? "Save the SSO settings first"
                    : undefined
                }
                onClick={() => void start("aws")}
              >
                <LogInIcon />{" "}
                {awsStatus?.signedIn ? "Sign in again" : "Sign in"}
              </Button>
            )}
            {awsStatus?.mode && (
              <Button
                variant="outline"
                onClick={() => void act(() => post("/api/signins/aws/signout"))}
              >
                <LogOutIcon /> Sign out
              </Button>
            )}
          </CardFooter>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StatusDot
                state={
                  s?.windows.signedIn
                    ? s.windows.error
                      ? "warn"
                      : "ok"
                    : "off"
                }
              />{" "}
              Windows (domain)
            </CardTitle>
            <CardDescription>
              SQL Server with Windows authentication. Stored encrypted; also
              used to renew Kerberos tickets.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col gap-3 text-sm">
            {s?.windows.signedIn && (
              <div className="flex flex-col gap-2">
                <div>
                  {s.windows.domain}\
                  <span className="font-semibold">{s.windows.user}</span>
                </div>
                {s.windows.error && (
                  <ErrorAlert>Kerberos: {s.windows.error}</ErrorAlert>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Domain">
                <Input
                  placeholder="Domain (NetBIOS)"
                  value={win.domain}
                  onChange={(e) => setWin({ ...win, domain: e.target.value })}
                />
              </Field>
              <Field label="Realm">
                <Input
                  placeholder="Kerberos realm"
                  value={win.realm}
                  onChange={(e) => setWin({ ...win, realm: e.target.value })}
                />
              </Field>
              <Field label="User">
                <Input
                  placeholder="User name"
                  value={win.user}
                  onChange={(e) => setWin({ ...win, user: e.target.value })}
                />
              </Field>
              <Field label="Password">
                <Input
                  type="password"
                  placeholder="Password"
                  value={win.password}
                  onChange={(e) => setWin({ ...win, password: e.target.value })}
                />
              </Field>
            </div>
          </CardContent>
          <CardFooter className="flex-wrap gap-2">
            <Button
              disabled={!win.user || !win.password || busy}
              onClick={() => void act(() => post("/api/signins/windows", win))}
            >
              <SaveIcon /> Save
            </Button>
            {s?.windows.signedIn && (
              <Button
                variant="outline"
                onClick={() =>
                  void act(() => post("/api/signins/windows/signout"))
                }
              >
                <LogOutIcon /> Forget
              </Button>
            )}
          </CardFooter>
        </Card>
      </div>
      {message && (
        <Alert variant="info">
          <InfoIcon />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
