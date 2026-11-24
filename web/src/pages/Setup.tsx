import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CircleAlertIcon,
  FlaskConicalIcon,
  LockOpenIcon,
  SparklesIcon,
} from "lucide-react";
import { useState } from "react";
import { Field, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { Input } from "@/components/ui/input";
import { post, useEvents, useLoad } from "../api";
import { RunPanel } from "../components/RunPanel";
import { SignIns } from "../components/SignIns";
import type { McpStatus, RunSnapshot } from "../types";
import { McpServersPage } from "./McpServers";
import { SettingsForm } from "./Settings";

const STEPS = [
  "Welcome",
  "Sign in",
  "MCP servers",
  "Work tracking",
  "Test & finish",
];

/** First-run wizard: passphrase, sign-ins, MCP servers, work tracking, engine test. Every step can be skipped and redone later. */
export function SetupPage({
  onFinished,
  passphraseSet,
}: {
  onFinished: () => void;
  passphraseSet: boolean;
}) {
  const [step, setStep] = useState(passphraseSet ? 1 : 0);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [error, setError] = useState<string>();
  const [testRun, setTestRun] = useState<string>();
  const mcp = useLoad<McpStatus[]>("/api/mcp");
  useEvents("mcp", () => mcp.reload());

  const savePassphrase = async (): Promise<void> => {
    if (pass !== pass2) {
      setError("The passphrases do not match.");
      return;
    }
    try {
      await post("/api/auth/setup", { passphrase: pass });
      setError(undefined);
      setStep(1);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const testEngine = async (): Promise<void> => {
    const run = await post<RunSnapshot>("/api/chat", {
      message:
        "This is a connectivity test. Reply with one short sentence confirming you are working and list the MCP servers you can see.",
      servers: (mcp.data ?? [])
        .filter((s) => s.state === "connected")
        .map((s) => s.name),
    });
    setTestRun(run.id);
  };
  const finish = async (): Promise<void> => {
    await post("/api/setup/complete");
    onFinished();
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-10">
      <div className="flex items-center gap-3">
        <div className="flex size-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <SparklesIcon className="size-5" />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">Orrery setup</h1>
      </div>
      <ol className="flex flex-wrap gap-2">
        {STEPS.map((s, i) => (
          <li key={s}>
            <Button
              variant={
                i === step ? "default" : i < step ? "secondary" : "outline"
              }
              size="sm"
              className="rounded-full"
              onClick={() =>
                passphraseSet || i === 0 ? setStep(i) : undefined
              }
            >
              {i < step ? (
                <CheckIcon />
              ) : (
                <span className="tabular-nums">{i + 1}.</span>
              )}{" "}
              {s}
            </Button>
          </li>
        ))}
      </ol>
      {step === 0 && (
        <Card className="max-w-lg">
          <CardHeader>
            <CardTitle>Welcome</CardTitle>
            <CardDescription>
              Orrery investigates issues across dev, staging and production with
              your MCP servers, works on your work tracker's items with coding
              agents, runs technical tests and scheduled automations.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm">
              Choose a passphrase to protect this app. Your sign-ins and secrets
              are stored encrypted on the data volume.
            </p>
            <Field label="Passphrase">
              <Input
                type="password"
                placeholder="Passphrase (8+ characters)"
                value={pass}
                onChange={(e) => setPass(e.target.value)}
              />
            </Field>
            <Field label="Repeat passphrase">
              <Input
                type="password"
                placeholder="Repeat passphrase"
                value={pass2}
                onChange={(e) => setPass2(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void savePassphrase()}
              />
            </Field>
            {error && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </CardContent>
          <CardFooter className="justify-end">
            <Button
              disabled={pass.length < 8}
              onClick={() => void savePassphrase()}
            >
              Continue <ArrowRightIcon />
            </Button>
          </CardFooter>
        </Card>
      )}
      {step === 1 && (
        <Card>
          <CardHeader>
            <CardTitle>Sign in</CardTitle>
            <CardDescription>
              Sign in once, like in VS Code. The app reuses these identities for
              the agents and every MCP server. You can skip any of them and come
              back later (Sign-ins page).
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SignIns onChange={() => mcp.reload()} />
          </CardContent>
          <CardFooter className="justify-end gap-2">
            <Button onClick={() => setStep(2)}>
              Next <ArrowRightIcon />
            </Button>
          </CardFooter>
        </Card>
      )}
      {step === 2 && (
        <Card>
          <CardHeader>
            <CardTitle>MCP servers</CardTitle>
            <CardDescription>
              Import your existing MCP configuration (mount{" "}
              <code>~/.copilot/mcp-config.json</code> to <code>/import</code> or
              paste it), or add servers from the catalog. A server that fails
              does not block anything; fix it later from the MCP Servers page.
            </CardDescription>
          </CardHeader>
          <CardContent className="[&_.page]:p-0">
            <McpServersPage />
          </CardContent>
          <CardFooter className="justify-between gap-2">
            <Button variant="outline" onClick={() => setStep(1)}>
              <ArrowLeftIcon /> Back
            </Button>
            <Button onClick={() => setStep(3)}>
              Next <ArrowRightIcon />
            </Button>
          </CardFooter>
        </Card>
      )}
      {step === 3 && (
        <Card>
          <CardHeader>
            <CardTitle>Work tracking</CardTitle>
            <CardDescription>
              Optional: the board whose sprint you work on (Azure DevOps, Jira,
              GitHub, GitLab or Linear) and the repositories agents may clone.
              Needed for Work Items and Tests.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SettingsForm sections={["ado", "repos", "git"]} />
          </CardContent>
          <CardFooter className="justify-between gap-2">
            <Button variant="outline" onClick={() => setStep(2)}>
              <ArrowLeftIcon /> Back
            </Button>
            <Button onClick={() => setStep(4)}>
              Next <ArrowRightIcon />
            </Button>
          </CardFooter>
        </Card>
      )}
      {step === 4 && (
        <Card>
          <CardHeader>
            <CardTitle>Test &amp; finish</CardTitle>
            <CardDescription>
              {(mcp.data ?? []).filter((s) => s.state === "connected").length}{" "}
              of {(mcp.data ?? []).length} MCP servers connected
            </CardDescription>
            <CardAction>
              <Button variant="outline" onClick={() => void testEngine()}>
                <FlaskConicalIcon /> Test the AI engine
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <SettingsForm sections={["engine"]} />
            {testRun && (
              <div className="test-run overflow-hidden rounded-lg border">
                <RunPanel id={testRun} compact />
              </div>
            )}
          </CardContent>
          <CardFooter className="justify-between gap-2">
            <Button variant="outline" onClick={() => setStep(3)}>
              <ArrowLeftIcon /> Back
            </Button>
            <Button onClick={() => void finish()}>
              <CheckIcon /> Finish setup
            </Button>
          </CardFooter>
        </Card>
      )}
    </div>
  );
}

export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState<string>();
  const login = async (): Promise<void> => {
    try {
      await post("/api/auth/login", { passphrase: pass });
      onLoggedIn();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="flex min-h-svh items-center justify-center bg-muted/40 p-6">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <div className="mx-auto mb-2 flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <SparklesIcon className="size-5" />
          </div>
          <CardTitle className="text-xl">Orrery</CardTitle>
          <CardDescription>Enter your passphrase to unlock.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Input
            type="password"
            autoFocus
            placeholder="Passphrase"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void login()}
          />
          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Button className="w-full" onClick={() => void login()}>
            <LockOpenIcon /> Unlock
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export function SignInsPage() {
  return (
    <div className="page">
      <PageHeader
        title="Sign-ins"
        description="The identities the app uses for agents and MCP servers. MCP servers that need their own browser sign-in (Atlassian, ...) are signed in from the MCP Servers page."
      />
      <SignIns />
    </div>
  );
}
