import { CheckCircle2Icon, CircleAlertIcon, LogInIcon, PlugZapIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { post, useEvents } from "../api";
import type { ConsoleState, EngineCheck } from "../types";
import { ConsoleView } from "./SignIns";

/**
 * Tests an engine: saves the pending settings first (the key typed a moment ago), then asks the server to sign in to
 * the agent or call the API. Success carries the models the engine offers and its default model.
 */
export function useEngineCheck(engine: string, flush: () => Promise<void>) {
  const [check, setCheck] = useState<EngineCheck>();
  const [checking, setChecking] = useState(false);
  const run = useCallback(async (): Promise<void> => {
    setChecking(true);
    try {
      await flush();
      setCheck(await post<EngineCheck>(`/api/engines/${encodeURIComponent(engine)}/check`));
    } catch (e) {
      setCheck({ ok: false, message: (e as Error).message, models: [], needsSignIn: false });
    } finally {
      setChecking(false);
    }
  }, [engine, flush]);
  return { check, checking, run };
}

/**
 * Connection status of an engine with the ways to fix it: test, sign in (agents the app can sign in) and the key field
 * the caller renders next to it. `autoTest` runs one test when the panel first appears, for an engine just enabled.
 */
export function EngineConnection({
  check,
  checking,
  onTest,
  autoTest,
  signInKind,
  isDefault,
  onUseDefault,
  needsHint,
  children,
}: {
  check?: EngineCheck;
  checking: boolean;
  onTest: () => Promise<void>;
  autoTest?: boolean;
  /** Sign-in kind of the app (`/api/signins/:kind/start`); none when the agent has no in-app sign-in. */
  signInKind?: string;
  isDefault: boolean;
  onUseDefault: () => void;
  /** What to do when the test fails for want of a sign-in or key. */
  needsHint: ReactNode;
  children?: ReactNode;
}) {
  const [consoleState, setConsoleState] = useState<ConsoleState>();
  const [startError, setStartError] = useState<string>();
  useEffect(() => {
    if (autoTest) {
      void onTest();
    }
    // Once, when the panel appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEvents(consoleState ? `console:${consoleState.id}` : "console:none", (e) => {
    const s = e.data as ConsoleState;
    setConsoleState(s);
    if (s.done && s.ok) {
      void onTest();
    }
  });
  const signIn = async (): Promise<void> => {
    setStartError(undefined);
    try {
      setConsoleState(await post<ConsoleState>(`/api/signins/${signInKind}/start`, {}));
    } catch (e) {
      setStartError((e as Error).message);
    }
  };
  const signingIn = !!consoleState && !consoleState.done;
  return (
    <div className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {checking ? (
          <span className="flex items-center gap-2 text-muted-foreground">
            <Spinner /> Testing the connection...
          </span>
        ) : check?.ok ? (
          <span className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
            <CheckCircle2Icon className="size-4" /> {check.message}
          </span>
        ) : check ? (
          <span className="flex items-center gap-2 text-destructive">
            <CircleAlertIcon className="size-4 shrink-0" /> Not connected
          </span>
        ) : (
          <span className="text-muted-foreground">Connection not tested yet.</span>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          {signInKind && (
            <Button variant={check?.needsSignIn ? "default" : "outline"} size="sm" disabled={signingIn || checking} onClick={() => void signIn()}>
              <LogInIcon /> Sign in
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={checking || signingIn} onClick={() => void onTest()}>
            <PlugZapIcon /> Test connection
          </Button>
          {check?.ok && !isDefault && (
            <Button size="sm" onClick={onUseDefault}>
              Use as default engine
            </Button>
          )}
        </div>
      </div>
      {check && !check.ok && !checking && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription className="flex flex-col gap-1">
            <span className="break-words">{check.message}</span>
            {check.needsSignIn && <span>{needsHint}</span>}
          </AlertDescription>
        </Alert>
      )}
      {startError && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>{startError}</AlertDescription>
        </Alert>
      )}
      {consoleState && <ConsoleView state={consoleState} onClose={() => setConsoleState(undefined)} />}
      {children}
    </div>
  );
}
