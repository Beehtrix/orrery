import { GlobeIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { Field } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { put, useLoad } from "../../api";
import { useAutoSave, useSaveStatusSlot } from "@/lib/autosave";
import type { TestEnvironment, VendorPortal } from "../../types";

type PortalDraft = VendorPortal & { password: string; totpSecret: string };

const TEST_ENVIRONMENTS: { id: TestEnvironment; label: string }[] = [
  { id: "dev", label: "Technical test (DEV)" },
  { id: "staging", label: "FA test (staging)" },
  { id: "local", label: "Local test" },
];

function portalProblem(list: VendorPortal[]): string | undefined {
  const bad = list.find(
    (p) => !p.name.trim() || !/^https:\/\//i.test(p.url.trim()),
  );
  return bad
    ? `${bad.name.trim() || "a portal"} needs a name and an https sign-in URL.`
    : undefined;
}

export function PortalSettings() {
  const loaded = useLoad<VendorPortal[]>("/api/portals");
  const [portals, setPortals] = useState<PortalDraft[]>();
  const reset = (list: VendorPortal[]): void =>
    setPortals(list.map((p) => ({ ...p, password: "", totpSecret: "" })));
  useEffect(() => {
    if (loaded.data) {
      reset(loaded.data);
    }
  }, [loaded.data]);
  const submit = async (
    list: PortalDraft[],
    clear?: { id: string; field: "password" | "totpSecret" },
  ): Promise<void> => {
    const next = await put<VendorPortal[]>("/api/portals", {
      portals: list.map(
        ({ passwordSet: _p, totpSet: _t, password, totpSecret, ...p }) => ({
          ...p,
          ...(password ? { password } : {}),
          ...(totpSecret ? { totpSecret } : {}),
          ...(clear && clear.id === p.id ? { [clear.field]: "" } : {}),
        }),
      ),
    });
    // Keeps what was typed meanwhile; takes the ids and stored-secret flags from the server.
    setPortals((cur) =>
      cur?.map((p, i) => {
        const saved = next[i];
        const sent = list[i];
        return saved
          ? {
              ...p,
              id: saved.id,
              passwordSet: saved.passwordSet,
              totpSet: saved.totpSet,
              password: sent && p.password === sent.password ? "" : p.password,
              totpSecret:
                sent && p.totpSecret === sent.totpSecret ? "" : p.totpSecret,
            }
          : p;
      }),
    );
  };
  const [clearError, setClearError] = useState<string>();
  const autosave = useAutoSave(
    portals?.map(
      ({
        password: _p,
        totpSecret: _t,
        passwordSet: _ps,
        totpSet: _ts,
        ...p
      }) => p,
    ),
    () => submit(portals ?? []),
    (list) => portalProblem(list as VendorPortal[]),
  );
  useSaveStatusSlot(autosave.state, autosave.message);
  if (!portals) {
    return loaded.error ? (
      <Alert variant="destructive">
        <AlertDescription>{loaded.error}</AlertDescription>
      </Alert>
    ) : null;
  }
  const setPortal = (i: number, patch: Partial<PortalDraft>): void =>
    setPortals(portals.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const clearSecret = (id: string, field: "password" | "totpSecret"): void => {
    setClearError(undefined);
    submit(portals, { id, field }).catch((e: Error) =>
      setClearError(e.message),
    );
  };
  const flushSecret = (typed: string): void => {
    if (typed) {
      void autosave.flush();
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GlobeIcon className="size-4 text-muted-foreground" /> Vendor portals
        </CardTitle>
        <CardDescription>
          Accounts the tester signs in to with the Playwright browser to confirm
          each result in the vendor portal (for example Partner Center on the UK
          instance). Passwords and authenticator keys are encrypted; the agent
          only gets a placeholder name that the browser server replaces when
          typing, and gets MFA codes from the app.
        </CardDescription>
        <CardAction className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setPortals([
                ...portals,
                {
                  id: "",
                  name: "Partner Center UK",
                  vendor: "Microsoft",
                  instance: "UK",
                  url: "https://partner.microsoft.com/dashboard",
                  username: "",
                  environments: ["dev", "local"],
                  notes: "",
                  passwordSet: false,
                  totpSet: false,
                  password: "",
                  totpSecret: "",
                },
              ])
            }
          >
            <PlusIcon /> Add portal
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {portals.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No portal yet. Tests then judge on API responses, logs and databases
            only.
          </p>
        )}
        {portals.map((p, i) => (
          <div
            key={p.id || `new-${i}`}
            className="flex flex-col gap-4 rounded-lg border p-4"
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Name">
                <Input
                  value={p.name}
                  onChange={(e) => setPortal(i, { name: e.target.value })}
                />
              </Field>
              <Field label="Vendor">
                <Input
                  value={p.vendor}
                  placeholder="Microsoft"
                  onChange={(e) => setPortal(i, { vendor: e.target.value })}
                />
              </Field>
              <Field label="Instance">
                <Input
                  value={p.instance}
                  placeholder="UK"
                  onChange={(e) => setPortal(i, { instance: e.target.value })}
                />
              </Field>
              <Field label="Sign-in URL">
                <Input
                  className="font-mono"
                  value={p.url}
                  onChange={(e) => setPortal(i, { url: e.target.value })}
                />
              </Field>
              <Field label="User">
                <Input
                  value={p.username}
                  placeholder="someone@tenant.onmicrosoft.com"
                  onChange={(e) => setPortal(i, { username: e.target.value })}
                />
              </Field>
              <Field label="Password">
                <div className="flex gap-2">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={p.password}
                    placeholder={
                      p.passwordSet ? "Stored; type to replace" : "Not set"
                    }
                    onChange={(e) => setPortal(i, { password: e.target.value })}
                    onBlur={() => flushSecret(p.password)}
                  />
                  {p.passwordSet && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => clearSecret(p.id, "password")}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </Field>
            </div>
            <Field
              label="Authenticator key (optional)"
              hint="The base32 key shown under 'Can't scan the QR code?' when you add an authenticator app to the account (My Sign-ins > Security info > Add method > Authenticator app > I want to use a different authenticator app). Without it, the agent asks you when the portal requires MFA."
            >
              <div className="flex gap-2 sm:max-w-md">
                <Input
                  type="password"
                  autoComplete="off"
                  value={p.totpSecret}
                  placeholder={
                    p.totpSet ? "Stored; type to replace" : "Not set"
                  }
                  onChange={(e) => setPortal(i, { totpSecret: e.target.value })}
                  onBlur={() => flushSecret(p.totpSecret)}
                />
                {p.totpSet && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => clearSecret(p.id, "totpSecret")}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </Field>
            <Field
              label="Notes for the tester"
              hint="Where to look in the portal, test customers, traps. No secrets."
            >
              <Textarea
                rows={2}
                value={p.notes}
                onChange={(e) => setPortal(i, { notes: e.target.value })}
              />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap gap-4">
                {TEST_ENVIRONMENTS.map((env) => (
                  <Label key={env.id} className="cursor-pointer font-normal">
                    <Checkbox
                      checked={p.environments.includes(env.id)}
                      onCheckedChange={(v) =>
                        setPortal(i, {
                          environments:
                            v === true
                              ? [...p.environments, env.id]
                              : p.environments.filter((x) => x !== env.id),
                        })
                      }
                    />
                    {env.label}
                  </Label>
                ))}
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setPortals(portals.filter((_, j) => j !== i))}
              >
                <Trash2Icon /> Remove
              </Button>
            </div>
          </div>
        ))}
        {clearError && (
          <Alert variant="destructive">
            <AlertDescription>{clearError}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
