import {
  ArrowLeftIcon,
  ChevronDownIcon,
  CircleStopIcon,
  CopyIcon,
  DownloadIcon,
  EyeOffIcon,
  FileTextIcon,
  CircleDotIcon,
  FlagIcon,
  GripVerticalIcon,
  HistoryIcon,
  ListChecksIcon,
  LogInIcon,
  PlayIcon,
  PlusIcon,
  Redo2Icon,
  RepeatIcon,
  SearchIcon,
  SettingsIcon,
  SkipForwardIcon,
  SparklesIcon,
  Trash2Icon,
  Undo2Icon,
  VariableIcon,
  WrenchIcon,
  ZapIcon,
} from 'lucide-react';
import { type DragEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Field } from '@/components/layout';
import { WorkItemPicker } from '@/components/WorkItemPicker';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SaveStatus, useAutoSave } from '@/lib/autosave';
import { cn, itemRef } from '@/lib/utils';
import { backTarget } from '@/nav';
import { del, download, post, put, timeAgo, useEvents, useLoad } from '../../api';
import { Inspector, type InspectorTab, KeyValueEditor, VarsContext } from './Inspector';
import {
  artifactUrl,
  duration,
  type E2eEnvironment,
  type E2eMeta,
  type E2eRun,
  type E2eTest,
  iconOf,
  makeStep,
  newId,
  PALETTE,
  type PageElement,
  type PageSource,
  type PaletteItem,
  RUN_STATUS,
  type RunSummary,
  type Step,
  type StepResult,
  summaryOf,
  TYPE_STYLE,
  variablesBefore,
} from './model';
import { ExportMenu, SignInPanel, StatusIcon } from './RunView';
import { checkOf } from './PagePicker';
import { RecorderDialog } from './Recorder';

const DRAG_TYPE = 'application/x-orrery-e2e';
const ENV_KEY = 'e2e.environment';
const HISTORY_LIMIT = 100;
const COALESCE_MS = 1000;

type DragData = { kind: 'palette'; id: string } | { kind: 'move'; index: number };

const typing = (el: EventTarget | null): boolean => el instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);

/** Undo/redo of the design; quick successive edits (typing) count as one change. */
function useHistory(test: E2eTest | undefined, setTest: (t: E2eTest) => void) {
  const past = useRef<E2eTest[]>([]);
  const future = useRef<E2eTest[]>([]);
  const lastAt = useRef(0);
  const [, force] = useState(0);
  const record = useCallback((prev: E2eTest, checkpoint = false) => {
    const now = Date.now();
    if (checkpoint || now - lastAt.current > COALESCE_MS) {
      past.current = [...past.current, prev].slice(-HISTORY_LIMIT);
      future.current = [];
      force((n) => n + 1);
    }
    lastAt.current = checkpoint ? 0 : now;
  }, []);
  const undo = (): void => {
    const prev = past.current.at(-1);
    if (!prev || !test) {
      return;
    }
    past.current = past.current.slice(0, -1);
    future.current = [test, ...future.current];
    lastAt.current = 0;
    setTest(prev);
  };
  const redo = (): void => {
    const next = future.current[0];
    if (!next || !test) {
      return;
    }
    future.current = future.current.slice(1);
    past.current = [...past.current, test];
    lastAt.current = 0;
    setTest(next);
  };

  return { record, undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0 };
}

function Palette({ onAdd }: { onAdd: (item: PaletteItem) => void }) {
  const [q, setQ] = useState('');
  const items = PALETTE.filter((p) => !q.trim() || `${p.label} ${p.hint} ${p.group}`.toLowerCase().includes(q.trim().toLowerCase()));
  const groups = [...new Set(items.map((i) => i.group))];

  return (
    <aside className="flex min-h-0 w-60 shrink-0 flex-col border-r bg-sidebar/40" aria-label="Steps palette">
      <div className="flex flex-col gap-2 p-3">
        <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Add a step</div>
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className="h-8 pl-7 text-sm" aria-label="Search steps" />
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pb-3">
        {groups.map((g) => (
          <div key={g} className="flex flex-col gap-0.5">
            <div className="px-1 pb-0.5 text-[11px] font-medium text-muted-foreground">{g}</div>
            {items
              .filter((i) => i.group === g)
              .map((item) => (
                <button
                  key={item.id}
                  data-slot="e2e-button"
                  type="button"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: 'palette', id: item.id } satisfies DragData));
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  onClick={() => onAdd(item)}
                  title={`${item.hint}. Drag onto the canvas, or click to add after the selected step.`}
                  className="group flex cursor-grab items-center gap-2 rounded-md border border-transparent px-1.5 py-1.5 text-left text-sm hover:border-border hover:bg-background active:cursor-grabbing"
                >
                  <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5', TYPE_STYLE[item.type].color)}>
                    <item.icon />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate leading-tight">{item.label}</span>
                    <span className="truncate text-[11px] leading-tight text-muted-foreground">{item.hint}</span>
                  </span>
                </button>
              ))}
          </div>
        ))}
        {items.length === 0 && <div className="px-1 text-xs text-muted-foreground">No step matches.</div>}
      </div>
    </aside>
  );
}

function Gap({
  index,
  dragging,
  onDrop,
  onInsert,
}: {
  index: number;
  dragging: boolean;
  onDrop: (index: number, data: DragData) => void;
  onInsert: (index: number, item: PaletteItem) => void;
}) {
  const [over, setOver] = useState(false);

  return (
    <div
      className={cn('group/gap relative flex w-full flex-col items-center transition-all', dragging ? 'h-12' : 'h-9')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG_TYPE)) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const raw = e.dataTransfer.getData(DRAG_TYPE);
        if (raw) {
          e.preventDefault();
          onDrop(index, JSON.parse(raw) as DragData);
        }
      }}
    >
      <div className={cn('absolute inset-y-0 w-px bg-border', over && 'bg-primary')} />
      {dragging ? (
        <div
          className={cn(
            'z-10 my-auto h-7 w-[380px] rounded-md border-2 border-dashed text-center text-[11px] leading-6 text-muted-foreground',
            over ? 'border-primary bg-primary/10 text-primary' : 'border-border/70 bg-background/60',
          )}
        >
          Drop here
        </div>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              data-slot="e2e-button"
              type="button"
              aria-label={`Insert a step at position ${index + 1}`}
              className="z-10 my-auto flex size-5 cursor-pointer items-center justify-center rounded-full border bg-background text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover/gap:opacity-100 focus-visible:opacity-100 hover:border-primary hover:text-primary data-[state=open]:opacity-100"
            >
              <PlusIcon className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" className="max-h-96 w-64">
            {[...new Set(PALETTE.map((p) => p.group))].map((g, gi) => (
              <div key={g}>
                {gi > 0 && <DropdownMenuSeparator />}
                <DropdownMenuLabel>{g}</DropdownMenuLabel>
                {PALETTE.filter((p) => p.group === g).map((p) => (
                  <DropdownMenuItem key={p.id} onSelect={() => onInsert(index, p)}>
                    <p.icon /> {p.label}
                  </DropdownMenuItem>
                ))}
              </div>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function NodeButton({ label, onClick, children, danger }: { label: string; onClick: () => void; children: ReactNode; danger?: boolean }) {
  return (
    <button
      data-slot="e2e-button"
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        'flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3.5',
        danger && 'hover:text-destructive',
      )}
    >
      {children}
    </button>
  );
}

function StepNode({
  step,
  index,
  selected,
  result,
  runId,
  running,
  onSelect,
  onRunStep,
  onRunFrom,
  onDuplicate,
  onToggle,
  onDelete,
  onDragStart,
  onDragEnd,
}: {
  step: Step;
  index: number;
  selected: boolean;
  result?: StepResult;
  runId?: string;
  running: boolean;
  onSelect: () => void;
  onRunStep: () => void;
  onRunFrom: () => void;
  onDuplicate: () => void;
  onToggle: () => void;
  onDelete: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const Icon = iconOf(step);
  const style = TYPE_STYLE[step.type];
  const status = result?.status;
  const shot = result?.artifacts.findLast((a) => a.kind === 'screenshot');

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Step ${index + 1}: ${step.title}`}
      aria-pressed={selected}
      data-step-id={step.id}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind: 'move', index } satisfies DragData));
        e.dataTransfer.effectAllowed = 'move';
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          onSelect();
        }
      }}
      className={cn(
        'group/node relative w-[380px] cursor-pointer rounded-xl border-2 bg-card shadow-sm transition-all outline-none hover:shadow-md focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected ? 'border-primary shadow-md' : 'border-border',
        step.disabled && 'border-dashed opacity-55',
        status === 'failed' && !selected && 'border-destructive/70',
        status === 'passed' && !selected && 'border-emerald-500/50',
        status === 'running' && 'border-sky-500 shadow-[0_0_0_4px] shadow-sky-500/15',
        status === 'waiting' && 'border-amber-500 shadow-[0_0_0_4px] shadow-amber-500/15',
      )}
    >
      <div className="flex items-center gap-2.5 p-2.5">
        <GripVerticalIcon className="size-3.5 shrink-0 cursor-grab text-muted-foreground/40 group-hover/node:text-muted-foreground" />
        <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4.5', style.color)}>
          <Icon />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground tabular-nums">{index + 1}</span>
            <span className="truncate text-sm font-medium">{step.title}</span>
          </div>
          <span className="truncate font-mono text-[11px] text-muted-foreground" title={summaryOf(step)}>
            {summaryOf(step) || style.label}
          </span>
        </div>
        {status && (
          <span className="flex shrink-0 flex-col items-end gap-0.5" title={result?.error ?? status}>
            <StatusIcon status={status} />
            {result?.durationMs !== undefined && <span className="text-[10px] text-muted-foreground tabular-nums">{duration(result.durationMs)}</span>}
          </span>
        )}
      </div>
      {(step.assertions.length > 0 || step.extract.length > 0 || step.retry || step.alwaysRun || step.continueOnFail || step.disabled || shot) && (
        <div className="flex items-center gap-1 border-t px-2.5 py-1.5">
          {step.assertions.length > 0 && (
            <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[10px]" title={`${step.assertions.length} assertion(s)`}>
              <ListChecksIcon />{' '}
              {result && (result.status === 'passed' || result.status === 'failed') && result.assertions.length
                ? `${result.assertions.filter((a) => a.passed).length}/${result.assertions.length}`
                : step.assertions.length}
            </Badge>
          )}
          {step.extract.filter((x) => x.name).length > 0 && (
            <Badge
              variant="outline"
              className="max-w-40 gap-1 px-1.5 py-0 font-mono text-[10px] text-pink-500"
              title={`Saves ${step.extract.map((x) => x.name).join(', ')}`}
            >
              <VariableIcon />{' '}
              <span className="truncate">
                {step.extract
                  .map((x) => x.name)
                  .filter(Boolean)
                  .join(', ')}
              </span>
            </Badge>
          )}
          {step.retry && (
            <Badge
              variant="outline"
              className="gap-1 px-1.5 py-0 text-[10px]"
              title={`Up to ${step.retry.attempts} attempts, ${step.retry.intervalSec}s apart`}
            >
              <RepeatIcon /> {step.retry.attempts}x
            </Badge>
          )}
          {step.alwaysRun && (
            <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[10px]" title="Always runs (cleanup)">
              <WrenchIcon /> cleanup
            </Badge>
          )}
          {step.continueOnFail && (
            <Badge variant="outline" className="px-1.5 py-0 text-[10px]" title="The run goes on when this step fails">
              non-blocking
            </Badge>
          )}
          {step.disabled && (
            <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px]">
              <EyeOffIcon /> disabled
            </Badge>
          )}
          {shot && runId && (
            <img src={artifactUrl(runId, shot.file)} alt="" className="ml-auto h-8 w-14 rounded border object-cover object-top" loading="lazy" />
          )}
        </div>
      )}
      {result?.status === 'failed' && result.error && (
        <div className="truncate border-t bg-destructive/5 px-2.5 py-1 text-[11px] text-destructive" title={result.error}>
          {result.error}
        </div>
      )}
      <div className="absolute -top-3 right-2 hidden items-center gap-0.5 rounded-md border bg-background p-0.5 shadow-sm group-hover/node:flex group-focus-within/node:flex">
        <NodeButton label="Run only this step" onClick={onRunStep}>
          {running ? <Spinner /> : <PlayIcon />}
        </NodeButton>
        <NodeButton label="Run from this step" onClick={onRunFrom}>
          <SkipForwardIcon />
        </NodeButton>
        <NodeButton label="Duplicate (Ctrl+D)" onClick={onDuplicate}>
          <CopyIcon />
        </NodeButton>
        <NodeButton label={step.disabled ? 'Enable' : 'Disable'} onClick={onToggle}>
          <EyeOffIcon />
        </NodeButton>
        <NodeButton label="Delete (Del)" onClick={onDelete} danger>
          <Trash2Icon />
        </NodeButton>
      </div>
    </div>
  );
}

function TerminalNode({
  icon,
  title,
  children,
  onClick,
  active,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  onClick?: () => void;
  active?: boolean;
}) {
  return (
    <button
      data-slot="e2e-button"
      type="button"
      onClick={onClick}
      className={cn(
        'flex w-[380px] cursor-pointer items-center gap-2.5 rounded-full border-2 bg-card px-3 py-2 text-left shadow-sm transition-colors hover:border-primary/60',
        active ? 'border-primary' : 'border-border',
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium">{title}</span>
        <span className="truncate text-[11px] text-muted-foreground">{children}</span>
      </span>
    </button>
  );
}

function TestPanel({
  test,
  onChange,
  runs,
  navigate,
  onDelete,
  onDuplicate,
}: {
  test: E2eTest;
  onChange: (t: E2eTest) => void;
  runs: RunSummary[];
  navigate: (p: string) => void;
  onDelete: () => void;
  onDuplicate: () => void;
}) {
  const [tags, setTags] = useState(test.tags.join(', '));
  useEffect(() => setTags(test.tags.join(', ')), [test.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const b = test.settings.browser;
  const setSettings = (patch: Partial<E2eTest['settings']>): void => onChange({ ...test, settings: { ...test.settings, ...patch } });
  const setBrowser = (patch: Partial<E2eTest['settings']['browser']>): void => setSettings({ browser: { ...b, ...patch } });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex items-center gap-2 border-b p-3">
        <SettingsIcon className="size-4 text-muted-foreground" />
        <span className="flex-1 text-sm font-medium">Test</span>
        <span className="text-[11px] text-muted-foreground">Select a step to edit it</span>
      </div>
      <div className="flex flex-col gap-4 p-3">
        <Field label="Description" hint="What the test proves; it heads the report.">
          <Textarea
            rows={3}
            value={test.description}
            onChange={(e) => onChange({ ...test, description: e.target.value })}
            placeholder="A customer places an order in the shop; the order reaches billing and shows in the portal."
          />
        </Field>
        <Field label="Work item">
          {test.workItem ? (
            <div className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
              <a href={test.workItem.url ?? '#'} target="_blank" rel="noreferrer" className="shrink-0 font-mono text-xs">
                {itemRef(test.workItem)}
              </a>
              <span className="truncate">{test.workItem.title}</span>
              <Button variant="ghost" size="xs" className="ml-auto" onClick={() => onChange({ ...test, workItem: undefined })}>
                Unlink
              </Button>
            </div>
          ) : (
            <WorkItemPicker
              onChange={(hit) => hit && onChange({ ...test, workItem: { id: hit.id, title: hit.title, url: hit.url } })}
              noun="work item"
              emptyHint="Link the story, bug or task this test proves."
            />
          )}
        </Field>
        <Field label="Tags" hint="Comma separated">
          <Input
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            onBlur={() =>
              onChange({
                ...test,
                tags: [
                  ...new Set(
                    tags
                      .split(',')
                      .map((t) => t.trim())
                      .filter(Boolean),
                  ),
                ],
              })
            }
            className="h-8"
            placeholder="smoke, billing"
          />
        </Field>
        <Field label="Inputs" hint="Test variables with default values; a run can change them (Run with inputs). Values may use environment variables.">
          <KeyValueEditor
            rows={test.vars}
            onChange={(vars) => onChange({ ...test, vars })}
            keyPlaceholder="name"
            valuePlaceholder="default value"
            toggles={false}
          />
        </Field>
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <span className="text-sm font-medium">Run settings</span>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={test.settings.stopOnFailure} onCheckedChange={(on) => setSettings({ stopOnFailure: on })} /> Stop at the first failure (cleanup
            steps still run)
          </label>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Default timeout (s)">
              <Input
                type="number"
                min={1}
                max={600}
                value={test.settings.defaultTimeoutSec}
                onChange={(e) => setSettings({ defaultTimeoutSec: Number(e.target.value) || 30 })}
                className="h-8"
              />
            </Field>
            <Field label="Screenshots">
              <NativeSelect
                size="sm"
                value={test.settings.screenshots}
                onChange={(e) => setSettings({ screenshots: e.target.value as E2eTest['settings']['screenshots'] })}
              >
                <option value="browser-steps">After every browser step</option>
                <option value="failures">Only on failures</option>
              </NativeSelect>
            </Field>
          </div>
        </div>
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <span className="text-sm font-medium">Browser</span>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Width">
              <Input type="number" value={b.width} onChange={(e) => setBrowser({ width: Number(e.target.value) })} className="h-8" />
            </Field>
            <Field label="Height">
              <Input type="number" value={b.height} onChange={(e) => setBrowser({ height: Number(e.target.value) })} className="h-8" />
            </Field>
            <Field label="Browser">
              <NativeSelect size="sm" value={b.channel} onChange={(e) => setBrowser({ channel: e.target.value as E2eTest['settings']['browser']['channel'] })}>
                <option value="auto">Automatic</option>
                <option value="msedge">Edge</option>
                <option value="chromium">Chromium</option>
              </NativeSelect>
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={b.ignoreHttpsErrors} onCheckedChange={(on) => setBrowser({ ignoreHttpsErrors: on })} /> Accept invalid HTTPS certificates
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={!b.headless} onCheckedChange={(on) => setBrowser({ headless: !on })} /> Show the browser window (local runs on Windows only)
          </label>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">Recent runs</span>
            {runs.length > 0 && (
              <Button variant="link" size="xs" onClick={() => navigate(`/e2e/runs?test=${test.id}`)}>
                All runs
              </Button>
            )}
          </div>
          {runs.length === 0 && <div className="text-xs text-muted-foreground">No run yet.</div>}
          {runs.slice(0, 8).map((r) => (
            <button
              key={r.id}
              data-slot="e2e-button"
              type="button"
              onClick={() => navigate(`/e2e/runs/${r.id}`)}
              className="flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted/50"
            >
              <Badge variant={RUN_STATUS[r.status].variant} className="px-1.5 py-0 text-[10px]">
                {RUN_STATUS[r.status].label}
              </Badge>
              <span className="truncate">{r.envName}</span>
              {r.trigger === 'partial' && <span className="text-muted-foreground">partial</span>}
              <span className="ml-auto shrink-0 text-muted-foreground">
                {r.passed}/{r.total} · {timeAgo(r.createdAt)}
              </span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2 border-t pt-3">
          <Button variant="outline" size="xs" onClick={onDuplicate}>
            <CopyIcon /> Duplicate
          </Button>
          <Button variant="outline" size="xs" onClick={() => void download(`/api/e2e/tests/${test.id}/definition`, `${test.name}.e2e.json`)}>
            <DownloadIcon /> Export definition
          </Button>
          <Button variant="outline" size="xs" className="text-destructive" onClick={onDelete}>
            <Trash2Icon /> Delete test
          </Button>
        </div>
      </div>
    </div>
  );
}

function InputsDialog({ test, open, onClose, onRun }: { test: E2eTest; open: boolean; onClose: () => void; onRun: (inputs: Record<string, string>) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    if (open) {
      setValues(Object.fromEntries(test.vars.map((v) => [v.key, v.value])));
    }
  }, [open, test.vars]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Run with inputs</DialogTitle>
          <DialogDescription>Values for this run only; the defaults of the test stay as they are.</DialogDescription>
        </DialogHeader>
        {test.vars.length === 0 && (
          <div className="text-sm text-muted-foreground">This test has no inputs. Add them in the test panel (click an empty part of the canvas).</div>
        )}
        {test.vars.map((v) => (
          <Field key={v.key} label={<span className="font-mono">{v.key}</span>}>
            <Input value={values[v.key] ?? ''} onChange={(e) => setValues({ ...values, [v.key]: e.target.value })} className="font-mono text-sm" />
          </Field>
        ))}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => onRun(values)}>
            <PlayIcon /> Run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function Designer({ testId, navigate }: { testId: string; navigate: (p: string) => void }) {
  const loaded = useLoad<E2eTest>(`/api/e2e/tests/${testId}`);
  const envs = useLoad<E2eEnvironment[]>('/api/e2e/environments');
  const meta = useLoad<E2eMeta>('/api/e2e/meta');
  const runs = useLoad<RunSummary[]>(`/api/e2e/runs?testId=${testId}&limit=30`);
  const [test, setTestState] = useState<E2eTest>();
  const [selectedId, setSelectedId] = useState<string>();
  const [tab, setTab] = useState<InspectorTab>('config');
  const [envId, setEnvId] = useState(() => localStorage.getItem(ENV_KEY) ?? 'local');
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string>();
  const [inputsOpen, setInputsOpen] = useState(false);
  const [signInOpen, setSignInOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [starting, setStarting] = useState<string>();
  const canvasRef = useRef<HTMLDivElement>(null);
  const history = useHistory(test, (t) => setTestState(t));
  const back = backTarget({ path: '/e2e', label: 'All tests' });

  useEffect(() => {
    if (loaded.data && loaded.data.id !== test?.id) {
      setTestState(loaded.data);
    }
  }, [loaded.data, test?.id]);
  useEffect(() => {
    if (envs.data?.length && !envs.data.some((e) => e.id === envId)) {
      setEnvId(envs.data[0].id);
    }
  }, [envs.data, envId]);
  useEffect(() => localStorage.setItem(ENV_KEY, envId), [envId]);

  const setTest = useCallback(
    (next: E2eTest, checkpoint = false) => {
      setTestState((prev) => {
        if (prev) {
          history.record(prev, checkpoint);
        }

        return next;
      });
    },
    [history],
  );
  const lastSaved = useRef<string>(undefined);
  const latestTest = useRef(test);
  latestTest.current = test;
  const save = useAutoSave(test, async (t) => {
    await put<E2eTest>(`/api/e2e/tests/${t.id}`, t);
    lastSaved.current = JSON.stringify(t);
  });
  useEffect(() => {
    if (test && lastSaved.current === undefined) {
      lastSaved.current = JSON.stringify(test);
    }
  }, [test]);
  // Closing the tab right after an edit would lose it (the save waits for typing to pause).
  useEffect(() => {
    const onHide = (): void => {
      const t = latestTest.current;
      const body = t && JSON.stringify(t);
      if (body && body !== lastSaved.current) {
        void fetch(`/api/e2e/tests/${t.id}`, {
          method: 'PUT',
          keepalive: true,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
      }
    };
    window.addEventListener('pagehide', onHide);

    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  // The latest run drives the live view; steps it skipped show the latest full run instead.
  const latestId = runs.data?.[0]?.id;
  const fullId = runs.data?.find((r) => r.trigger === 'manual')?.id;
  const latest = useLoad<E2eRun>(latestId ? `/api/e2e/runs/${latestId}` : undefined);
  const full = useLoad<E2eRun>(fullId && fullId !== latestId ? `/api/e2e/runs/${fullId}` : undefined);
  useEvents('e2e.run', (e) => {
    const d = e.data as { id: string; testId: string };
    if (d.testId === testId) {
      runs.reload();
      if (d.id === latestId) {
        latest.reload();
      }
      if (d.id !== latestId && d.id === fullId) {
        full.reload();
      }
    }
  });
  const resultOf = (stepId: string): { result: StepResult; runId: string } | undefined => {
    for (const r of [latest.data, full.data]) {
      const s = r?.steps.find((x) => x.stepId === stepId);
      if (r && s && !(s.status === 'skipped' && r.trigger === 'partial')) {
        return { result: s, runId: r.id };
      }
    }

    return undefined;
  };
  const activeRun = latest.data && (latest.data.status === 'running' || latest.data.status === 'waiting') ? latest.data : undefined;
  const waitingStep = activeRun?.status === 'waiting' ? activeRun.steps.find((s) => s.status === 'waiting') : undefined;
  // The dialog opens by itself when a run starts waiting for a sign-in, and closes when it is done.
  const signInStepId = waitingStep?.signIn?.waiting ? waitingStep.stepId : undefined;
  useEffect(() => setSignInOpen(!!signInStepId), [signInStepId]);

  const selectedIndex = test?.steps.findIndex((s) => s.id === selectedId) ?? -1;
  const selected = selectedIndex >= 0 ? test!.steps[selectedIndex] : undefined;
  const env = envs.data?.find((e) => e.id === envId);
  const varsCtx = useMemo(
    () => ({ vars: test ? variablesBefore(test, selectedIndex < 0 ? test.steps.length : selectedIndex, env) : [], dynamic: meta.data?.dynamicVariables ?? [] }),
    [test, selectedIndex, env, meta.data],
  );

  const updateSteps = (fn: (steps: Step[]) => Step[], checkpoint = false): void => {
    if (test) {
      setTest({ ...test, steps: fn(test.steps) }, checkpoint);
    }
  };
  const insert = (index: number, item: PaletteItem): void => {
    const step = makeStep(item);
    updateSteps((steps) => [...steps.slice(0, index), step, ...steps.slice(index)], true);
    setSelectedId(step.id);
    setTab('config');
  };
  // Pages the earlier browser steps kept in the last runs, nearest first; the selected step's own page last.
  const pageSources = (): PageSource[] => {
    if (!test || selectedIndex < 0) {
      return [];
    }
    const order = [...test.steps.keys()]
      .filter((i) => i < selectedIndex)
      .reverse()
      .concat(selectedIndex);

    return order.flatMap((i) => {
      const r = test.steps[i].type === 'browser' ? resultOf(test.steps[i].id) : undefined;

      return r?.result.page ? [{ stepId: test.steps[i].id, title: test.steps[i].title, runId: r.runId, index: i, elements: r.result.page.elements }] : [];
    });
  };
  // Recording continues from the page the test is on at the insertion point.
  const recordStartUrl = (): string => {
    const upTo = selectedIndex >= 0 ? selectedIndex + 1 : (test?.steps.length ?? 0);
    const opener = test?.steps
      .slice(0, upTo)
      .filter((s) => s.type === 'browser' && !s.disabled && (s.config.action === 'navigate' || s.config.action === 'login'))
      .at(-1);

    return (opener?.config.url as string | undefined) || '{{baseUrl}}/';
  };
  const addCheck = (afterIndex: number, el: PageElement): void => {
    const read = PALETTE.find((p) => p.id === 'browser-read');
    if (!read) {
      return;
    }
    const check = checkOf(el);
    const label = (el.label || el.text || el.value || el.selector).slice(0, 40);
    const step: Step = {
      ...makeStep(read),
      title: `Check ${label}`,
      config: { action: 'read', selector: el.selector },
      assertions: [{ id: newId(), path: check.path, op: 'eq', expected: check.expected }],
    };
    updateSteps((steps) => [...steps.slice(0, afterIndex + 1), step, ...steps.slice(afterIndex + 1)], true);
    setSelectedId(step.id);
    setTab('config');
  };
  const move = (from: number, to: number): void => {
    updateSteps((steps) => {
      const next = [...steps];
      const [s] = next.splice(from, 1);
      next.splice(to > from ? to - 1 : to, 0, s);

      return next;
    }, true);
  };
  const duplicate = (index: number): void => {
    if (!test) {
      return;
    }
    const src = test.steps[index];
    const copy: Step = {
      ...structuredClone(src),
      id: newId(),
      title: `${src.title} (copy)`,
      assertions: src.assertions.map((a) => ({ ...a, id: newId() })),
      extract: src.extract.map((x) => ({ ...x, id: newId() })),
    };
    updateSteps((steps) => [...steps.slice(0, index + 1), copy, ...steps.slice(index + 1)], true);
    setSelectedId(copy.id);
  };
  const remove = (index: number): void => {
    if (!test) {
      return;
    }
    const next = test.steps[index + 1] ?? test.steps[index - 1];
    updateSteps((steps) => steps.filter((_, i) => i !== index), true);
    setSelectedId(next?.id);
  };
  const onDrop = (index: number, data: DragData): void => {
    setDragging(false);
    if (data.kind === 'palette') {
      const item = PALETTE.find((p) => p.id === data.id);
      if (item) {
        insert(index, item);
      }
    } else if (data.index !== index && data.index + 1 !== index) {
      move(data.index, index);
    }
  };

  const start = async (body: Record<string, unknown>, key: string): Promise<void> => {
    if (!test) {
      return;
    }
    setStarting(key);
    setError(undefined);
    try {
      await save.flush();
      await post<E2eRun>(`/api/e2e/tests/${test.id}/run`, { envId, ...body });
      runs.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(undefined);
    }
  };
  const runAll = (inputs?: Record<string, string>): void => void start({ inputs }, 'all');
  const runStep = (stepId: string): void => {
    setSelectedId(stepId);
    setTab('result');
    void start({ only: [stepId], seedFromRunId: latestId }, stepId);
  };
  const runFrom = (stepId: string): void => void start({ fromStepId: stepId, seedFromRunId: latestId }, `from-${stepId}`);
  // The run waits for the next render so the save sends the test with the setting on.
  const [rerunStepId, setRerunStepId] = useState<string>();
  const acceptCertificate = (stepId: string): void => {
    if (test) {
      setTest({ ...test, settings: { ...test.settings, browser: { ...test.settings.browser, ignoreHttpsErrors: true } } }, true);
      setRerunStepId(stepId);
    }
  };
  useEffect(() => {
    if (rerunStepId && test?.settings.browser.ignoreHttpsErrors) {
      setRerunStepId(undefined);
      runStep(rerunStepId);
    }
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!test || typing(e.target) || document.querySelector('[role="dialog"]')) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          history.redo();
        } else {
          history.undo();
        }
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        history.redo();
      } else if (selectedIndex >= 0 && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        remove(selectedIndex);
      } else if (selectedIndex >= 0 && mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicate(selectedIndex);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const next = test.steps[Math.min(test.steps.length - 1, Math.max(0, selectedIndex + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) {
          e.preventDefault();
          if (e.altKey && selectedIndex >= 0) {
            move(selectedIndex, e.key === 'ArrowDown' ? Math.min(test.steps.length, selectedIndex + 2) : Math.max(0, selectedIndex - 1));
          } else {
            setSelectedId(next.id);
          }
        }
      } else if (e.key === 'Escape') {
        setSelectedId(undefined);
      }
    };
    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  });
  useEffect(() => {
    if (selectedId) {
      canvasRef.current?.querySelector(`[data-step-id="${selectedId}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [selectedId]);

  if (loaded.error) {
    return (
      <div className="page">
        <Alert variant="destructive">
          <AlertDescription>{loaded.error}</AlertDescription>
        </Alert>
      </div>
    );
  }
  if (!test) {
    return (
      <div className="page items-center">
        <Spinner />
      </div>
    );
  }
  const latestRun = latest.data;
  const enabledSteps = test.steps.filter((s) => !s.disabled).length;

  return (
    <VarsContext.Provider value={varsCtx}>
      <div className="page full flex flex-col">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-3">
          <Button variant="ghost" size="icon-sm" onClick={() => back.go(navigate)} aria-label={back.label} title={back.label}>
            <ArrowLeftIcon />
          </Button>
          <Input
            value={test.name}
            onChange={(e) => setTest({ ...test, name: e.target.value })}
            className="h-8 max-w-80 border-transparent text-base font-semibold shadow-none hover:border-input"
            aria-label="Test name"
          />
          {test.workItem && (
            <a href={test.workItem.url ?? '#'} target="_blank" rel="noreferrer" title={test.workItem.title}>
              <Badge variant="outline" className="font-mono">
                {itemRef(test.workItem)}
              </Badge>
            </a>
          )}
          <SaveStatus state={save.state} message={save.message} className="ml-1" />
          <div className="ml-auto flex items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={() => setRecording(true)} title="Use the application in a live browser; your actions become steps">
              <CircleDotIcon className="text-red-500" /> Record
            </Button>
            <Button variant="ghost" size="icon-sm" disabled={!history.canUndo} onClick={history.undo} aria-label="Undo" title="Undo (Ctrl+Z)">
              <Undo2Icon />
            </Button>
            <Button variant="ghost" size="icon-sm" disabled={!history.canRedo} onClick={history.redo} aria-label="Redo" title="Redo (Ctrl+Shift+Z)">
              <Redo2Icon />
            </Button>
            <NativeSelect
              size="sm"
              value={envId}
              onChange={(e) => setEnvId(e.target.value)}
              className="w-40"
              aria-label="Environment"
              title="Environment the runs use"
            >
              {envs.data?.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </NativeSelect>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => navigate('/e2e/environments')}
              aria-label="Edit environments"
              title="Edit environments and their variables"
            >
              <SettingsIcon />
            </Button>
            {activeRun ? (
              <Button variant="outline" size="sm" onClick={() => void post(`/api/e2e/runs/${activeRun.id}/cancel`).then(() => latest.reload())}>
                <CircleStopIcon /> Stop
              </Button>
            ) : (
              <div className="inline-flex">
                <Button
                  size="sm"
                  className="rounded-r-none"
                  disabled={!enabledSteps || !!starting}
                  onClick={() => runAll()}
                  title={`Run all steps on ${env?.name ?? envId}`}
                >
                  {starting === 'all' ? <Spinner /> : <PlayIcon />} Run test
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="sm"
                      className="rounded-l-none border-l border-primary-foreground/20 px-2"
                      aria-label="More ways to run"
                      disabled={!enabledSteps}
                    >
                      <ChevronDownIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64">
                    <DropdownMenuItem onSelect={() => setInputsOpen(true)}>
                      <VariableIcon /> Run with inputs...
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!selected} onSelect={() => selected && runFrom(selected.id)}>
                      <SkipForwardIcon /> Run from the selected step
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!selected} onSelect={() => selected && runStep(selected.id)}>
                      <ZapIcon /> Run only the selected step
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
            {latestRun && (
              <Button variant="outline" size="sm" onClick={() => navigate(`/e2e/runs/${latestRun.id}`)} title="Open the report of the latest run">
                <FileTextIcon /> Report
              </Button>
            )}
          </div>
        </div>
        {error && (
          <Alert variant="destructive" className="rounded-none border-x-0 border-t-0">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {waitingStep && activeRun && (
          <Alert variant="warning" className="rounded-none border-x-0 border-t-0">
            <AlertDescription className="flex flex-wrap items-center gap-2">
              <span className="flex-1">
                Step {activeRun.steps.indexOf(waitingStep) + 1} ({waitingStep.title}){' '}
                {waitingStep.signIn?.waiting ? 'waits for you to sign in.' : 'waits for your check.'}
              </span>
              {waitingStep.signIn?.waiting && (
                <Button size="xs" onClick={() => setSignInOpen(true)}>
                  <LogInIcon /> Sign in now
                </Button>
              )}
              <Button size="xs" variant="outline" onClick={() => navigate(`/e2e/runs/${activeRun.id}`)}>
                Open the run
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <div className="flex min-h-0 flex-1">
          <Palette onAdd={(item) => insert(selectedIndex >= 0 ? selectedIndex + 1 : test.steps.length, item)} />
          <div
            ref={canvasRef}
            className="relative min-w-0 flex-1 overflow-auto bg-[radial-gradient(circle,var(--color-border)_1px,transparent_1px)] [background-size:20px_20px]"
            onClick={(e) => {
              if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.canvas) {
                setSelectedId(undefined);
              }
            }}
            onDragOver={(e) => e.dataTransfer.types.includes(DRAG_TYPE) && e.preventDefault()}
            onDrop={(e) => {
              const raw = e.dataTransfer.getData(DRAG_TYPE);
              if (raw && e.target === e.currentTarget) {
                e.preventDefault();
                onDrop(test.steps.length, JSON.parse(raw) as DragData);
              }
            }}
            onDragEnter={(e: DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE) && setDragging(true)}
            onDragEnd={() => setDragging(false)}
          >
            <div data-canvas="1" className="mx-auto flex min-h-full w-fit flex-col items-center px-10 py-8">
              <TerminalNode icon={<PlayIcon />} title="Start" onClick={() => setSelectedId(undefined)} active={!selected}>
                {env?.name ?? 'No environment'} · {test.vars.length ? `${test.vars.length} input${test.vars.length > 1 ? 's' : ''}` : 'no inputs'} ·{' '}
                {enabledSteps} step{enabledSteps === 1 ? '' : 's'}
              </TerminalNode>
              {test.steps.map((step, i) => (
                <div key={step.id} className="flex flex-col items-center">
                  <Gap index={i} dragging={dragging} onDrop={onDrop} onInsert={insert} />
                  <StepNode
                    step={step}
                    index={i}
                    selected={step.id === selectedId}
                    result={resultOf(step.id)?.result}
                    runId={resultOf(step.id)?.runId}
                    running={starting === step.id}
                    onSelect={() => setSelectedId(step.id)}
                    onRunStep={() => runStep(step.id)}
                    onRunFrom={() => runFrom(step.id)}
                    onDuplicate={() => duplicate(i)}
                    onToggle={() => updateSteps((steps) => steps.map((s) => (s.id === step.id ? { ...s, disabled: !s.disabled || undefined } : s)), true)}
                    onDelete={() => remove(i)}
                    onDragStart={() => setTimeout(() => setDragging(true))}
                    onDragEnd={() => setDragging(false)}
                  />
                </div>
              ))}
              <Gap index={test.steps.length} dragging={dragging} onDrop={onDrop} onInsert={insert} />
              {test.steps.length === 0 && (
                <div className="mb-4 flex w-[380px] flex-col items-center gap-2 rounded-xl border-2 border-dashed bg-background/70 p-6 text-center">
                  <SparklesIcon className="size-6 text-primary" />
                  <div className="text-sm font-medium">Design the flow</div>
                  <div className="text-xs text-muted-foreground">
                    Drag steps from the left, or click one, to call APIs, drive a browser, query databases, publish and expect messages, and check what comes
                    back.
                  </div>
                </div>
              )}
              <TerminalNode
                icon={latestRun ? <HistoryIcon /> : <FlagIcon />}
                title={latestRun ? `Last run: ${RUN_STATUS[latestRun.status].label}` : 'End'}
                onClick={latestRun ? () => navigate(`/e2e/runs/${latestRun.id}`) : undefined}
              >
                {latestRun
                  ? `${latestRun.env.name} · ${
                      latestRun.trigger === 'partial'
                        ? `${latestRun.steps.filter((s) => s.status === 'passed').length} of ${latestRun.steps.filter((s) => s.status !== 'skipped').length} selected step(s) passed`
                        : `${latestRun.steps.filter((s) => s.status === 'passed').length}/${latestRun.steps.length} passed`
                    } · ${timeAgo(latestRun.createdAt)}`
                  : 'Run the test to get a report with screenshots and evidence'}
              </TerminalNode>
              {latestRun && !activeRun && (
                <div className="mt-3">
                  <ExportMenu runId={latestRun.id} size="xs" />
                </div>
              )}
            </div>
          </div>
          <aside className="flex min-h-0 w-[440px] shrink-0 flex-col border-l bg-background" aria-label={selected ? 'Step editor' : 'Test settings'}>
            {selected ? (
              <Inspector
                key={selected.id}
                step={selected}
                index={selectedIndex}
                onChange={(s) => updateSteps((steps) => steps.map((x) => (x.id === s.id ? s : x)))}
                meta={meta.data}
                result={resultOf(selected.id)?.result}
                runId={resultOf(selected.id)?.runId}
                tab={tab}
                onTab={setTab}
                pageSources={pageSources()}
                onAddCheck={addCheck}
                onAcceptCertificate={test.settings.browser.ignoreHttpsErrors || !!starting || !!activeRun ? undefined : () => acceptCertificate(selected.id)}
                actions={
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => runStep(selected.id)}
                      disabled={!!starting || !!activeRun}
                      aria-label="Run this step"
                      title="Run only this step (reuses the variables of the last run)"
                    >
                      {starting === selected.id ? <Spinner /> : <PlayIcon />}
                    </Button>
                    <Button variant="ghost" size="icon-sm" onClick={() => remove(selectedIndex)} aria-label="Delete the step" title="Delete (Del)">
                      <Trash2Icon />
                    </Button>
                  </>
                }
              />
            ) : (
              <TestPanel
                test={test}
                onChange={setTest}
                runs={runs.data ?? []}
                navigate={navigate}
                onDuplicate={() => void post<E2eTest>(`/api/e2e/tests/${test.id}/duplicate`).then((t) => navigate(`/e2e/tests/${t.id}`))}
                onDelete={() => {
                  if (confirm(`Delete "${test.name}" and all its runs?`)) {
                    void del(`/api/e2e/tests/${test.id}`)
                      .then(() => navigate('/e2e'))
                      .catch((e: Error) => setError(e.message));
                  }
                }}
              />
            )}
          </aside>
        </div>
      </div>
      <Dialog open={signInOpen && !!waitingStep?.signIn?.waiting} onOpenChange={setSignInOpen}>
        <DialogContent className="max-w-[min(1200px,95vw)]">
          <DialogHeader>
            <DialogTitle>{waitingStep?.title}</DialogTitle>
            <DialogDescription>{waitingStep?.signIn?.url}</DialogDescription>
          </DialogHeader>
          {activeRun && waitingStep && <SignInPanel run={activeRun} result={waitingStep} onDone={() => latest.reload()} />}
        </DialogContent>
      </Dialog>
      <RecorderDialog
        open={recording}
        onClose={() => setRecording(false)}
        testId={test.id}
        envId={envId}
        envName={env?.name ?? envId}
        defaultUrl={recordStartUrl()}
        insertAfter={selectedIndex >= 0 ? { index: selectedIndex + 1, title: test.steps[selectedIndex].title } : undefined}
        onDone={(steps) => {
          setRecording(false);
          const at = selectedIndex >= 0 ? selectedIndex + 1 : test.steps.length;
          // Recording usually starts on the page the test already opened: the duplicate Open page is dropped.
          const previous = test.steps
            .slice(0, at)
            .filter((s) => s.type === 'browser')
            .at(-1);
          const first = steps[0];
          const added =
            first && previous && first.config.action === 'navigate' && previous.config.action === 'navigate' && previous.config.url === first.config.url
              ? steps.slice(1)
              : steps;
          updateSteps((all) => [...all.slice(0, at), ...added, ...all.slice(at)], true);
          setSelectedId(added.at(-1)?.id);
        }}
      />
      <InputsDialog
        test={test}
        open={inputsOpen}
        onClose={() => setInputsOpen(false)}
        onRun={(inputs) => {
          setInputsOpen(false);
          runAll(inputs);
        }}
      />
    </VarsContext.Provider>
  );
}
