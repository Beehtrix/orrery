import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyPlusIcon,
  PlusIcon,
  RouteIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { del, put } from "../../api";
import { FlowTemplate, KindInfo, StepKind, StepScope, Templates } from "./shared";

export function TemplateEditor({
  data,
  onSaved,
}: {
  data: Templates;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState<FlowTemplate>();
  const [error, setError] = useState<string>();
  const kinds = (Object.entries(data.kinds) as [StepKind, KindInfo][]).filter(
    ([, info]) => info.scopes.length > 0,
  );
  const save = async (): Promise<void> => {
    if (!editing) {
      return;
    }
    setError(undefined);
    try {
      await put("/api/flows/templates", {
        id: editing.builtIn ? undefined : editing.id,
        name: editing.name,
        steps: editing.steps,
      });
      setEditing(undefined);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const move = (i: number, d: number): void => {
    if (!editing) {
      return;
    }
    const steps = [...editing.steps];
    [steps[i], steps[i + d]] = [steps[i + d], steps[i]];
    setEditing({ ...editing, steps });
  };
  return (
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      <Card className="h-fit gap-0 overflow-hidden py-0">
        {data.templates.map((t) => (
          <div
            key={t.id}
            className="flex items-center gap-2 border-b px-4 py-3 text-sm last:border-b-0"
          >
            <span className="min-w-0 flex-1 truncate font-medium">
              {t.name}
            </span>
            {t.builtIn && <Badge variant="outline">built-in</Badge>}
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7"
              title={t.builtIn ? "Duplicate" : "Edit"}
              onClick={() =>
                setEditing(
                  t.builtIn
                    ? { ...t, id: "", builtIn: false, name: `${t.name} (copy)` }
                    : t,
                )
              }
            >
              {t.builtIn ? <CopyPlusIcon /> : <SaveIcon />}
            </Button>
            {!t.builtIn && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7"
                title="Delete"
                onClick={() =>
                  confirm(`Delete template "${t.name}"?`) &&
                  void del(`/api/flows/templates/${t.id}`).then(onSaved)
                }
              >
                <Trash2Icon />
              </Button>
            )}
          </div>
        ))}
        <div className="p-3">
          <Button
            size="sm"
            variant="outline"
            className="w-full"
            onClick={() =>
              setEditing({
                id: "",
                name: "My flow",
                steps: [{ kind: "implement", scope: "each-task" }],
              })
            }
          >
            <PlusIcon /> New template
          </Button>
        </div>
      </Card>
      {editing ? (
        <Card className="gap-3">
          <CardHeader>
            <CardTitle className="text-base">
              {editing.id ? "Edit template" : "New template"}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Input
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              aria-label="Template name"
            />
            <p className="text-xs text-muted-foreground">
              Consecutive &quot;each task&quot; steps repeat for every task, one
              task after the other; &quot;once&quot; steps run once for the
              story.
            </p>
            {editing.steps.map((s, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="w-5 text-right text-xs text-muted-foreground">
                  {i + 1}
                </span>
                <NativeSelect
                  size="sm"
                  className="w-56"
                  value={s.kind}
                  onChange={(e) => {
                    const kind = e.target.value as StepKind;
                    const steps = [...editing.steps];
                    steps[i] = {
                      kind,
                      scope: data.kinds[kind].scopes.includes(s.scope)
                        ? s.scope
                        : data.kinds[kind].scopes[0],
                    };
                    setEditing({ ...editing, steps });
                  }}
                  aria-label="Step"
                >
                  {kinds.map(([k, info]) => (
                    <option key={k} value={k}>
                      {info.label}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  size="sm"
                  className="w-36"
                  value={s.scope}
                  onChange={(e) => {
                    const steps = [...editing.steps];
                    steps[i] = { ...s, scope: e.target.value as StepScope };
                    setEditing({ ...editing, steps });
                  }}
                  aria-label="Scope"
                >
                  {data.kinds[s.kind].scopes.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc === "each-task" ? "each task" : "once"}
                    </option>
                  ))}
                </NativeSelect>
                <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground xl:block">
                  {data.kinds[s.kind].description}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                  aria-label="Move up"
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  disabled={i === editing.steps.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label="Move down"
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  onClick={() =>
                    setEditing({
                      ...editing,
                      steps: editing.steps.filter((_, j) => j !== i),
                    })
                  }
                  aria-label="Remove step"
                >
                  <Trash2Icon />
                </Button>
              </div>
            ))}
            <div>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  setEditing({
                    ...editing,
                    steps: [
                      ...editing.steps,
                      { kind: "approval", scope: "once" },
                    ],
                  })
                }
              >
                <PlusIcon /> Add step
              </Button>
            </div>
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
              <Button onClick={() => void save()}>
                <SaveIcon /> Save template
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <EmptyState
          icon={<RouteIcon />}
          title="Flow templates"
          description="A template is the sequence of steps a flow runs. Duplicate a built-in one or create your own."
        />
      )}
    </div>
  );
}
