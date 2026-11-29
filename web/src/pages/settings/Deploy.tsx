import { RocketIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { put, useLoad } from "../../api";
import { useAutoSave, useSaveStatusSlot } from "@/lib/autosave";

export interface DeployConfigView {
  organization: string;
  project: string;
  repository: string;
  stgPipelineId: number;
  prdPipelineId: number;
  datadogEnv: { stg: string; prd: string };
  argocdUrl: { stg: string; prd: string };
  argocdToken: { stg: boolean; prd: boolean };
  announce: boolean;
  /** Names of the team chat channels that receive release announcements. */
  announceChannels: string[];
}

export function DeploySettings() {
  const loaded = useLoad<DeployConfigView>("/api/deploy/config");
  const [c, setC] = useState<DeployConfigView>();
  const [tokens, setTokens] = useState({ stg: "", prd: "" });
  useEffect(() => setC(loaded.data), [loaded.data]);
  const send = async (v: DeployConfigView): Promise<void> => {
    const sent = { tokens };
    const { argocdToken: _t, announceChannels: _a, ...rest } = v;
    const next = await put<DeployConfigView>("/api/deploy/config", {
      ...rest,
      ...(sent.tokens.stg || sent.tokens.prd
        ? {
            argocdToken: {
              ...(sent.tokens.stg ? { stg: sent.tokens.stg } : {}),
              ...(sent.tokens.prd ? { prd: sent.tokens.prd } : {}),
            },
          }
        : {}),
    });
    setC(
      (cur) =>
        cur && {
          ...cur,
          argocdToken: next.argocdToken,
          announceChannels: next.announceChannels,
        },
    );
    setTokens((cur) => ({
      stg: cur.stg === sent.tokens.stg ? "" : cur.stg,
      prd: cur.prd === sent.tokens.prd ? "" : cur.prd,
    }));
  };
  const autosave = useAutoSave(
    c && { ...c, argocdToken: undefined, announceChannels: undefined },
    () => (c ? send(c) : Promise.resolve()),
  );
  useSaveStatusSlot(autosave.state, autosave.message);
  if (!c) {
    return loaded.error ? (
      <Alert variant="destructive">
        <AlertDescription>{loaded.error}</AlertDescription>
      </Alert>
    ) : null;
  }
  const flushSecret = (typed: string): void => {
    if (typed) {
      void autosave.flush();
    }
  };
  const secret = (set: boolean): string =>
    set ? "Stored; type to replace" : "Not set";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RocketIcon className="size-4 text-muted-foreground" /> Release
          pipelines
        </CardTitle>
        <CardDescription>
          Releases go through the {c.repository} pipelines {c.stgPipelineId}{" "}
          (dev to stg) and {c.prdPipelineId} (stg to prd). The rollout is
          checked with Argo CD when configured, otherwise with Datadog.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {(["stg", "prd"] as const).map((env) => (
            <div key={env} className="flex flex-col gap-4">
              <Field label={`Argo CD URL (${env})`}>
                <Input
                  value={c.argocdUrl[env]}
                  placeholder="https://argocd.example.com"
                  onChange={(e) =>
                    setC({
                      ...c,
                      argocdUrl: { ...c.argocdUrl, [env]: e.target.value },
                    })
                  }
                />
              </Field>
              <Field
                label={`Argo CD token (${env}, optional)`}
                hint="An Argo CD API token adds the sync and health check. Without it, the rollout is checked with the image tag in Datadog logs."
              >
                <Input
                  type="password"
                  value={tokens[env]}
                  placeholder={secret(c.argocdToken[env])}
                  onChange={(e) =>
                    setTokens({ ...tokens, [env]: e.target.value })
                  }
                  onBlur={() => flushSecret(tokens[env])}
                />
              </Field>
              <Field label={`Datadog env tag (${env})`}>
                <Input
                  value={c.datadogEnv[env]}
                  onChange={(e) =>
                    setC({
                      ...c,
                      datadogEnv: { ...c.datadogEnv, [env]: e.target.value },
                    })
                  }
                />
              </Field>
            </div>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={c.announce}
            onCheckedChange={(v) => setC({ ...c, announce: v === true })}
          />
          Announce the release when its PR is ready (you see the message first;
          it is sent after 10 seconds unless you edit or cancel it)
        </label>
        <p className="text-sm text-muted-foreground">
          {c.announceChannels.length
            ? `Posted to: ${c.announceChannels.join(", ")}.`
            : "No channel receives release announcements yet."}{" "}
          Pick <em>Release announcements</em> on a Slack, Teams, Discord or
          webhook channel in Settings &gt; Team chat.
        </p>
      </CardContent>
    </Card>
  );
}
