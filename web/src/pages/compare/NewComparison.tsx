import { PlusIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { post, useLoad } from '../../api';
import { EffortSelect, ModelSelect, useModelChoice } from '../../components/ModelSelect';
import { type WorkItemHit, WorkItemPicker } from '../../components/WorkItemPicker';
import { type CapacityChoice, CapacityPanel } from './CapacityPanel';
import { type CapacityPlan, type CompareMeta, type TaskKind, type WorkflowId, TASK_LABELS } from './shared';

interface Row {
  key: string;
  engine: string;
  model: string;
  effort: string;
  workflow: WorkflowId;
  label: string;
  inputPrice: string;
  outputPrice: string;
}

export interface Prefill {
  kind?: TaskKind;
  workItem?: { id: number; title: string; key?: string; area?: string };
  repo?: string;
}

let counter = 0;
const blankRow = (engine: string): Row => ({
  key: `r${++counter}`,
  engine,
  model: '',
  effort: '',
  workflow: 'none',
  label: '',
  inputPrice: '',
  outputPrice: '',
});

const KIND_HINTS: Record<TaskKind, string> = {
  implement: 'Each candidate codes the task in its own checkout of your repository. Nothing is pushed and no pull request is opened.',
  investigate: 'Each candidate answers a question with read-only tools (MCP servers, and your repository when you pick one).',
  custom: 'Each candidate gets the same prompt in its own checkout of your repository.',
};

/** Engine, model and reasoning effort of one candidate (or the judge). */
function EnginePicker({
  engines,
  value,
  onChange,
}: {
  engines: CompareMeta['engines'];
  value: { engine: string; model: string; effort: string };
  onChange: (patch: Partial<{ engine: string; model: string; effort: string }>) => void;
}) {
  const choice = useModelChoice('chat', value.engine);
  useEffect(() => {
    if (choice.model !== value.model || choice.effort !== value.effort) {
      onChange({ model: choice.model, effort: choice.effort });
    }
    // The choice owns the model once the engine's list is loaded; this only reports it upward.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice.model, choice.effort]);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <NativeSelect
        className="w-52"
        size="sm"
        value={value.engine}
        aria-label="Engine"
        onChange={(e) => onChange({ engine: e.target.value, model: '', effort: '' })}
      >
        {engines.map((e) => (
          <option key={e.id} value={e.id}>
            {e.label}
          </option>
        ))}
      </NativeSelect>
      <ModelSelect choice={choice} size="sm" className="w-64" />
      <EffortSelect choice={choice} className="w-36" />
    </div>
  );
}

export function NewComparison({
  open,
  onClose,
  prefill,
  onStarted,
}: {
  open: boolean;
  onClose: () => void;
  prefill?: Prefill;
  onStarted: (id: string) => void;
}) {
  const meta = useLoad<CompareMeta>(open ? '/api/compare/meta' : undefined);
  const [kind, setKind] = useState<TaskKind>(prefill?.kind ?? 'implement');
  const [rows, setRows] = useState<Row[]>([]);
  const [workItem, setWorkItem] = useState<WorkItemHit | undefined>();
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [repo, setRepo] = useState(prefill?.repo ?? '');
  const [servers, setServers] = useState<string[]>([]);
  const [verify, setVerify] = useState('');
  const [setup, setSetup] = useState('');
  const [accept, setAccept] = useState({ path: '', content: '', command: '' });
  const [own, setOwn] = useState({ name: '', setup: '', phases: '', artifacts: '' });
  const [trials, setTrials] = useState(1);
  const [passes, setPasses] = useState(3);
  const [timeout, setTimeoutMin] = useState(30);
  const [judgeOn, setJudgeOn] = useState(true);
  const [judge, setJudge] = useState({ engine: '', model: '', effort: '' });
  const [choice, setChoice] = useState<CapacityChoice>({ strategy: 'auto', confirmed: false });
  const [plan, setPlan] = useState<CapacityPlan>();
  const [planError, setPlanError] = useState<string>();
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);

  const engines = useMemo(() => (meta.data?.engines ?? []).filter((e) => kind === 'investigate' || e.kind === 'acp'), [meta.data, kind]);

  // Opening the form starts it over from what it was opened for.
  useEffect(() => {
    if (open) {
      setKind(prefill?.kind ?? 'implement');
      setRepo(prefill?.repo ?? '');
      setWorkItem(prefill?.workItem ? { id: prefill.workItem.id, title: prefill.workItem.title, type: 'Work item', key: prefill.workItem.key } : undefined);
      setTitle('');
      setPrompt('');
      setError(undefined);
      setChoice({ strategy: 'auto', confirmed: false });
    }
  }, [open, prefill]);

  // Rows keep only engines the task kind allows; a first visit starts with two rows.
  useEffect(() => {
    if (!engines.length) {
      return;
    }
    setRows((current) => {
      const kept = current.map((r) => (engines.some((e) => e.id === r.engine) ? r : { ...r, engine: engines[0].id, model: '', effort: '' }));
      while (kept.length < 2) {
        kept.push(blankRow((engines[kept.length] ?? engines[0]).id));
      }
      return kept;
    });
    setJudge((j) => (j.engine ? j : { engine: meta.data?.engines[0]?.id ?? '', model: '', effort: '' }));
  }, [engines, meta.data]);

  useEffect(() => {
    if (!repo && meta.data?.repos.length === 1) {
      setRepo(meta.data.repos[0]);
    }
  }, [meta.data, repo]);

  const expanded = Array.from({ length: trials }, () => rows).flat();
  const engineKey = expanded.map((r) => r.engine).join(',');
  useEffect(() => {
    if (!open || rows.length < 2) {
      return;
    }
    let cancelled = false;
    setPlanning(true);
    const t = setTimeout(() => {
      post<CapacityPlan>('/api/compare/capacity', {
        taskKind: kind,
        candidates: expanded.map((r) => ({ engine: r.engine })),
        strategy: choice.strategy,
        concurrency: choice.concurrency,
      })
        .then((p) => {
          if (!cancelled) {
            setPlan(p);
            setPlanError(undefined);
          }
        })
        .catch((e: Error) => !cancelled && setPlanError(e.message))
        .finally(() => !cancelled && setPlanning(false));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // The plan depends on which engines run, not on their models.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, engineKey, choice.strategy, choice.concurrency]);

  const setRow = (key: string, patch: Partial<Row>): void => setRows((r) => r.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const max = meta.data?.maxCandidates ?? 12;
  const needsRepo = kind !== 'investigate';
  const duplicates = rows.some(
    (r, i) => rows.findIndex((x) => x.engine === r.engine && x.model === r.model && x.effort === r.effort && x.workflow === r.workflow) !== i,
  );
  const usesOwn = rows.some((r) => r.workflow === 'custom');
  const tooMany = expanded.length > max;
  const judgeIsCandidate = judgeOn && rows.some((r) => r.engine === judge.engine && r.model === judge.model);
  const weakJudge = judgeOn && /haiku|\bmini\b|nano|flash|lite|small/i.test(judge.model);
  const lines = (s: string): string[] =>
    s
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  const hasTask = !!workItem || (title.trim() !== '' && prompt.trim() !== '');
  const blocked = plan?.verdict === 'block' || (plan?.verdict === 'warn' && !choice.confirmed);
  const ready =
    hasTask &&
    (!needsRepo || !!repo) &&
    rows.length >= 2 &&
    !!plan &&
    !blocked &&
    !planError &&
    !tooMany &&
    (!usesOwn || (own.name.trim() !== '' && own.phases.trim() !== ''));

  const start = async (): Promise<void> => {
    setStarting(true);
    setError(undefined);
    try {
      const created = await post<{ id: string }>('/api/compare', {
        task: {
          kind,
          title: title.trim(),
          prompt: prompt.trim(),
          repo: repo || undefined,
          servers: kind === 'investigate' ? servers : [],
          verifyCommand: verify.trim() || undefined,
          setupCommand: setup.trim() || undefined,
          acceptance: needsRepo && accept.content.trim() ? accept : undefined,
          customWorkflow: usesOwn
            ? { name: own.name.trim(), setup: own.setup.trim() || undefined, phases: lines(own.phases), artifacts: lines(own.artifacts) }
            : undefined,
          workItem: workItem ? { id: workItem.id, area: prefill?.workItem?.area } : undefined,
        },
        candidates: expanded.map((r) => ({
          engine: r.engine,
          workflow: needsRepo ? r.workflow : 'none',
          model: r.model || undefined,
          effort: r.effort || undefined,
          label: r.label.trim() || undefined,
          price: r.inputPrice || r.outputPrice ? { inputPerM: Number(r.inputPrice || 0), outputPerM: Number(r.outputPrice || 0) } : undefined,
        })),
        strategy: choice.strategy,
        concurrency: choice.concurrency,
        force: choice.confirmed,
        judge: judgeOn && judge.engine ? { engine: judge.engine, model: judge.model || undefined, effort: judge.effort || undefined, passes } : undefined,
        timeoutMinutes: timeout,
      });
      onClose();
      onStarted(created.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Compare models on a task</DialogTitle>
          <DialogDescription>
            The same task goes to every engine and model you pick. You get their cost, tokens, time and results side by side, to see which one is best for you.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <div className="inline-flex w-fit rounded-md border p-0.5" role="tablist" aria-label="Kind of task">
              {(Object.keys(TASK_LABELS) as TaskKind[]).map((k) => (
                <button
                  data-slot="kind-tab"
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={kind === k}
                  className={cn('rounded px-3 py-1 text-sm', kind === k ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}
                  onClick={() => setKind(k)}
                >
                  {TASK_LABELS[k]}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{KIND_HINTS[kind]}</p>
          </div>

          <Field label="Work item (optional)" hint="Its title, description and acceptance criteria become the task. Or describe the task yourself below.">
            <WorkItemPicker area={prefill?.workItem?.area} value={workItem} onChange={setWorkItem} placeholder="Search by id, key or words of the title" />
          </Field>
          <div className="grid gap-3 md:grid-cols-[1fr_2fr]">
            <Field label={workItem ? 'Title (optional)' : 'Title'}>
              <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="Short name of the task" />
            </Field>
            <Field
              label={workItem ? 'Extra guidance (optional)' : kind === 'investigate' ? 'Question' : 'Task'}
              hint="Every candidate receives exactly this text."
            >
              <Textarea
                rows={4}
                value={prompt}
                maxLength={20000}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={kind === 'investigate' ? 'What do you want to know?' : 'What should be done, and how will you tell it is right?'}
              />
            </Field>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <Field label={needsRepo ? 'Repository' : 'Repository (optional)'} hint="Each candidate works in its own copy, on its own branch.">
              <NativeSelect value={repo} onChange={(e) => setRepo(e.target.value)}>
                <option value="">{needsRepo ? 'Pick a repository' : 'None'}</option>
                {meta.data?.repos.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              label="Check command (strongly advised)"
              hint="Run on a clean copy of each result, and on the unchanged code. Exit code 0 counts as passed. Without it nothing proves that a result works."
            >
              <Input value={verify} maxLength={500} onChange={(e) => setVerify(e.target.value)} placeholder="npm test" className="font-mono" />
            </Field>
          </div>

          {needsRepo && (
            <>
              <Field label="Setup command" hint="Run once in every checkout before the candidate starts, and not counted as its time.">
                <Input value={setup} maxLength={500} className="font-mono" placeholder="npm ci" onChange={(e) => setSetup(e.target.value)} />
              </Field>
              <details className="rounded-lg border p-3 text-sm">
                <summary className="cursor-pointer">Hidden acceptance test (the most reliable check)</summary>
                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <Field label="File" hint="Where the test goes in the repository. The candidates never see it.">
                    <Input
                      value={accept.path}
                      className="font-mono"
                      placeholder="test/acceptance.test.ts"
                      onChange={(e) => setAccept({ ...accept, path: e.target.value })}
                    />
                  </Field>
                  <Field label="Command">
                    <Input
                      value={accept.command}
                      className="font-mono"
                      placeholder="npx vitest run test/acceptance.test.ts"
                      onChange={(e) => setAccept({ ...accept, command: e.target.value })}
                    />
                  </Field>
                  <Field label="Test" className="md:col-span-2">
                    <Textarea rows={6} value={accept.content} className="font-mono" onChange={(e) => setAccept({ ...accept, content: e.target.value })} />
                  </Field>
                </div>
              </details>
            </>
          )}

          {kind === 'investigate' && (
            <Field label="MCP servers" hint="Only read-only servers are offered: nobody watches these runs.">
              <div className="flex flex-wrap gap-2">
                {meta.data?.servers.length === 0 && (
                  <span className="text-sm text-muted-foreground">
                    No read-only MCP server is enabled. The candidates will answer from the repository, if any, and their own knowledge.
                  </span>
                )}
                {meta.data?.servers.map((s) => {
                  const on = servers.includes(s.name);
                  return (
                    <button
                      data-slot="server-chip"
                      key={s.name}
                      type="button"
                      aria-pressed={on}
                      className={cn(
                        'rounded-md border px-2.5 py-1 text-sm',
                        on ? 'border-primary bg-primary/10' : 'text-muted-foreground hover:text-foreground',
                      )}
                      onClick={() => setServers(on ? servers.filter((n) => n !== s.name) : [...servers, s.name])}
                    >
                      {s.title ?? s.name}
                    </button>
                  );
                })}
              </div>
            </Field>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">Engines and models to compare</span>
              <Button
                size="sm"
                variant="outline"
                disabled={rows.length >= max || !engines.length}
                onClick={() => setRows([...rows, blankRow(engines[0]?.id ?? '')])}
              >
                <PlusIcon /> Add
              </Button>
            </div>
            {meta.loading && <Spinner />}
            {rows.map((r, i) => (
              <div key={r.key} className="flex flex-col gap-2 rounded-lg border p-3">
                <div className="flex items-start gap-2">
                  <span className="mt-1.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">{i + 1}</span>
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <EnginePicker engines={engines} value={r} onChange={(patch) => setRow(r.key, patch)} />
                    {needsRepo && (
                      <div className="flex flex-wrap items-center gap-2">
                        <NativeSelect
                          size="sm"
                          className="w-52"
                          aria-label="Framework"
                          value={r.workflow}
                          onChange={(e) => setRow(r.key, { workflow: e.target.value as WorkflowId })}
                        >
                          {meta.data?.workflows.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.label}
                              {w.version ? ` ${w.version}` : ''}
                            </option>
                          ))}
                        </NativeSelect>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={rows.length >= max}
                          title="Adds the same engine and model with the other choice, so the framework is the only difference"
                          onClick={() => setRows([...rows, { ...r, key: `r${++counter}`, workflow: r.workflow === 'none' ? 'speckit' : 'none' }])}
                        >
                          {r.workflow === 'none' ? 'Add it with a framework' : 'Add it without'}
                        </Button>
                      </div>
                    )}
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer">Name and price (optional)</summary>
                      <div className="mt-2 flex flex-wrap items-end gap-3">
                        <Field label="Name in the report">
                          <Input value={r.label} className="w-56" maxLength={80} onChange={(e) => setRow(r.key, { label: e.target.value })} />
                        </Field>
                        <Field label="USD per million input tokens" hint="Only used when the engine reports no cost.">
                          <Input value={r.inputPrice} className="w-40" inputMode="decimal" onChange={(e) => setRow(r.key, { inputPrice: e.target.value })} />
                        </Field>
                        <Field label="USD per million output tokens">
                          <Input value={r.outputPrice} className="w-40" inputMode="decimal" onChange={(e) => setRow(r.key, { outputPrice: e.target.value })} />
                        </Field>
                      </div>
                    </details>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Remove"
                    disabled={rows.length <= 2}
                    onClick={() => setRows(rows.filter((x) => x.key !== r.key))}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
            ))}
            {duplicates && (
              <Alert variant="warning">
                <AlertDescription>
                  Two candidates use the same engine, model and effort. That is useful to see how much one model varies from run to run; to compare models, pick
                  different ones.
                </AlertDescription>
              </Alert>
            )}
            {rows.length > 0 && !engines.length && !meta.loading && (
              <Alert>
                <AlertDescription>No engine is enabled for this kind of task. Switch one on in Settings &gt; Engines.</AlertDescription>
              </Alert>
            )}
          </div>

          {usesOwn && (
            <div className="grid gap-3 rounded-lg border p-3 md:grid-cols-2">
              <Field label="Name of your framework">
                <Input value={own.name} maxLength={40} onChange={(e) => setOwn({ ...own, name: e.target.value })} />
              </Field>
              <Field
                label="Command that sets it up (optional)"
                hint="Run in the checkout. It must install into the repository, not into the home folder, which every candidate shares."
              >
                <Input value={own.setup} className="font-mono" onChange={(e) => setOwn({ ...own, setup: e.target.value })} />
              </Field>
              <Field label="Steps" hint="One message to the agent per line, in order.">
                <Textarea rows={4} value={own.phases} onChange={(e) => setOwn({ ...own, phases: e.target.value })} />
              </Field>
              <Field label="Its files" hint="One folder or file per line. Left out of the diff and hidden from the judge.">
                <Textarea rows={4} value={own.artifacts} className="font-mono" onChange={(e) => setOwn({ ...own, artifacts: e.target.value })} />
              </Field>
            </div>
          )}

          <Field label="Runs of each" hint="Models vary from run to run. Three or more show what is typical; one shows what happened once.">
            <NativeSelect className="w-28" value={trials} onChange={(e) => setTrials(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {tooMany && (
            <Alert variant="destructive">
              <AlertDescription>
                {expanded.length} runs in total; at most {max} fit in one comparison.
              </AlertDescription>
            </Alert>
          )}

          <CapacityPanel plan={plan} loading={planning} error={planError} count={expanded.length} choice={choice} onChoice={setChoice} />

          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Switch checked={judgeOn} onCheckedChange={setJudgeOn} /> An AI judge scores the results
            </label>
            <p className="text-xs text-muted-foreground">
              It sees the results without knowing which model made them, and scores correctness, completeness, quality and safety. It costs a little extra; pick
              a strong model that is not one of the candidates when you can.
            </p>
            {judgeOn && (
              <label className="flex items-center gap-2 text-sm">
                Passes
                <NativeSelect className="w-20" size="sm" value={passes} onChange={(e) => setPasses(Number(e.target.value))}>
                  {[1, 3, 5].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </NativeSelect>
                <span className="text-xs text-muted-foreground">Independent, in a new order each time; the median counts.</span>
              </label>
            )}
            {(weakJudge || judgeIsCandidate) && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                {weakJudge ? 'This is a small model: it misses bugs and makes wrong claims more often. ' : ''}
                {judgeIsCandidate ? 'The judge is also a candidate and may favor its own style.' : ''}
              </p>
            )}
            {judgeOn && meta.data && <EnginePicker engines={meta.data.engines} value={judge} onChange={(patch) => setJudge((j) => ({ ...j, ...patch }))} />}
          </div>

          <Field label="Stop a candidate after" hint="Minutes. A candidate that is still working then is stopped and what it did so far is kept.">
            <Input type="number" min={5} max={240} className="w-28" value={timeout} onChange={(e) => setTimeoutMin(Number(e.target.value))} />
          </Field>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!ready || starting} onClick={() => void start()}>
            {starting && <Spinner />} Start comparison
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
