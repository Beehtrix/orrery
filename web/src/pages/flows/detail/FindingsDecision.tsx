import { CheckCircle2Icon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { post } from "../../../api";
import { Flow, FlowStep, MAX_TEST_FIX_CYCLES, TestFinding } from "../shared";

/** Per finding of a technical test: fix it in a fix cycle, or accept it with a reason. */
export function FindingsDecision({
  flow,
  step,
  findings,
  onChanged,
}: {
  flow: Flow;
  step: FlowStep;
  findings: TestFinding[];
  onChanged: (f: Flow) => void;
}) {
  const canFix = (flow.fixes?.length ?? 0) < MAX_TEST_FIX_CYCLES;
  const repos = [
    ...new Set([
      ...flow.tasks.map((t) => t.repo),
      ...(flow.fixes ?? []).map((x) => x.repo),
    ]),
  ];
  const [choice, setChoice] = useState<
    Record<string, { action: "fix" | "accept"; reason: string }>
  >(() =>
    Object.fromEntries(
      findings.map((f) => [
        f.id,
        { action: canFix ? "fix" : "accept", reason: "" },
      ]),
    ),
  );
  const [repo, setRepo] = useState(repos[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toFix = findings.filter((f) => choice[f.id]?.action === "fix").length;
  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const decisions = findings.map((f) => ({ id: f.id, ...choice[f.id] }));
      onChanged(
        await post<Flow>(`/api/flows/${flow.id}/steps/${step.id}/findings`, {
          decisions,
          repo: toFix ? repo : undefined,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const set = (
    id: string,
    patch: Partial<{ action: "fix" | "accept"; reason: string }>,
  ): void => setChoice((c) => ({ ...c, [id]: { ...c[id], ...patch } }));
  return (
    <div
      className="flex flex-col gap-2 rounded-lg border p-3"
      data-slot="test-findings"
    >
      <span className="text-xs font-medium text-muted-foreground">
        Test findings
        {step.state?.pageUrl && (
          <>
            {" "}
            (
            <a
              href={step.state.pageUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:underline"
            >
              test page
            </a>
            )
          </>
        )}
        : fix them in a new task (code, PR, merge, dev, re-test) or accept them
        with a reason recorded on the story.
      </span>
      {findings.map((f) => (
        <div
          key={f.id}
          className="flex flex-col gap-1.5 rounded-md border bg-muted/30 p-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={f.severity === "blocker" ? "destructive" : "secondary"}
            >
              {f.severity}
            </Badge>
            <span className="font-medium">{f.id}</span>
            <span className="min-w-0 flex-1">{f.title}</span>
            <NativeSelect
              className="h-8 w-32"
              value={choice[f.id]?.action}
              onChange={(e) =>
                set(f.id, { action: e.target.value as "fix" | "accept" })
              }
            >
              <option value="fix" disabled={!canFix}>
                Fix
              </option>
              <option value="accept">Accept</option>
            </NativeSelect>
          </div>
          {(f.expected || f.actual) && (
            <div className="text-xs text-muted-foreground">
              {f.expected && <div>Expected: {f.expected}</div>}
              {f.actual && <div>Actual: {f.actual}</div>}
            </div>
          )}
          {f.evidence &&
            (/^https:\/\//i.test(f.evidence) ? (
              <a
                href={f.evidence}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs"
              >
                Evidence <ExternalLinkIcon className="size-3" />
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                Evidence: {f.evidence}
              </span>
            ))}
          {choice[f.id]?.action === "accept" && (
            <Input
              className="h-8"
              placeholder="Why is it accepted without a fix?"
              value={choice[f.id].reason}
              onChange={(e) => set(f.id, { reason: e.target.value })}
            />
          )}
        </div>
      ))}
      {!canFix && (
        <p className="text-xs text-amber-600 dark:text-amber-300">
          The flow already ran {MAX_TEST_FIX_CYCLES} fix cycles: accept the
          remaining findings, or Skip.
        </p>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {toFix > 0 && repos.length > 1 && (
          <NativeSelect
            className="h-8 w-56"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
          >
            {repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </NativeSelect>
        )}
        <Button size="sm" disabled={busy} onClick={() => void submit()}>
          {busy ? <Spinner /> : <CheckCircle2Icon />}{" "}
          {toFix
            ? `Start fix cycle for ${toFix} finding(s)`
            : "Accept and continue"}
        </Button>
      </div>
    </div>
  );
}
