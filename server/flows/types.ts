import type { TestFinding } from '../engine/types.js';
import { newId } from '../util.js';

export type StepKind =
  'implement' | 'pr-review' | 'merge' | 'open-pr' | 'test-local' | 'wait-dev' | 'technical-test' | 'deploy-stg' | 'deploy-prd' | 'approval';
/** each-task: repeated for every task, in a block with the each-task steps next to it; once: runs once for the story. */
export type StepScope = 'each-task' | 'once';
/** per-task: a pull request per task; single: tasks are coded on one story branch and share one pull request. */
export type PrMode = 'per-task' | 'single';

export const STEP_KINDS: Record<StepKind, { label: string; scopes: StepScope[]; description: string }> = {
  implement: { label: 'Implement', scopes: ['each-task'], description: 'Copilot codes the task, reviews it and opens the pull request.' },
  'pr-review': { label: 'PR review', scopes: ['each-task'], description: 'Waits for approvals and checks; auto-pilot fixes review comments when on.' },
  merge: { label: 'Merge', scopes: ['each-task'], description: 'Merges when approved, green and without unresolved threads (auto-merge), or waits for you.' },
  // Added by the single pull request mode only, never picked in a template.
  'open-pr': { label: 'Open pull request', scopes: [], description: 'Pushes the story branch and opens one pull request for all its tasks.' },
  'test-local': {
    label: 'Test locally',
    scopes: ['each-task', 'once'],
    description: 'Builds and runs the feature branch in the container and tests it end to end.',
  },
  'wait-dev': {
    label: 'Wait for dev deploy',
    scopes: ['once', 'each-task'],
    description: 'Waits until the GitOps dev branch has the merged tag and Datadog dev logs show it.',
  },
  'technical-test': {
    label: 'Technical test (DEV)',
    scopes: ['once', 'each-task'],
    description: 'Runs the Technical test on DEV and documents it in Confluence.',
  },
  'deploy-stg': {
    label: 'Deploy to staging',
    scopes: ['once'],
    description: 'Starts the dev-to-stg release; you merge the release PR; waits for the rollout.',
  },
  'deploy-prd': {
    label: 'Deploy to production',
    scopes: ['once'],
    description: 'Starts the stg-to-prd release; you merge the release PR; waits for the rollout.',
  },
  approval: { label: 'Wait for my go', scopes: ['once', 'each-task'], description: 'Pauses until you click Continue.' },
};

export interface TemplateStep {
  kind: StepKind;
  scope: StepScope;
}

export interface FlowTemplate {
  id: string;
  name: string;
  steps: TemplateStep[];
  builtIn?: boolean;
}

export const DEFAULT_TEMPLATES: FlowTemplate[] = [
  {
    id: 'standard',
    name: 'Standard: tasks to staging',
    builtIn: true,
    steps: [
      { kind: 'implement', scope: 'each-task' },
      { kind: 'pr-review', scope: 'each-task' },
      { kind: 'test-local', scope: 'each-task' },
      { kind: 'merge', scope: 'each-task' },
      { kind: 'wait-dev', scope: 'once' },
      { kind: 'technical-test', scope: 'once' },
      { kind: 'deploy-stg', scope: 'once' },
    ],
  },
  {
    id: 'code-only',
    name: 'Code only: tasks merged',
    builtIn: true,
    steps: [
      { kind: 'implement', scope: 'each-task' },
      { kind: 'pr-review', scope: 'each-task' },
      { kind: 'merge', scope: 'each-task' },
    ],
  },
];

export type StepStatus = 'pending' | 'running' | 'waiting' | 'attention' | 'done' | 'skipped' | 'failed';
export const TERMINAL_STEPS: StepStatus[] = ['done', 'skipped'];

export interface FlowStep {
  id: string;
  kind: StepKind;
  title: string;
  /** Task this step works on; once-steps use the story. */
  taskId?: number;
  status: StepStatus;
  /** What it is doing or waiting for, in one line. */
  detail?: string;
  runIds: string[];
  prUrl?: string;
  deploymentIds?: string[];
  startedAt?: number;
  endedAt?: number;
  error?: string;
  /** Step-specific memory (handled review threads, merge commit, process task it covers...). */
  state?: Record<string, unknown>;
  /** What a waiting step is waiting on right now: checks, merge queue, release pipeline. */
  progress?: StepProgress;
}

export interface StepProgressItem {
  label: string;
  state: 'running' | 'queued' | 'success' | 'failure' | 'neutral';
  detail?: string;
  url?: string;
}

export interface StepProgress {
  summary?: string;
  items: StepProgressItem[];
  at: number;
}

export interface FlowTask {
  id: number;
  title: string;
  repo: string;
}

export type FlowStatus = 'running' | 'paused' | 'attention' | 'done' | 'stopped' | 'failed';

export interface FlowFix {
  cycle: number;
  /** Task created under the story for the fix. */
  taskId: number;
  repo: string;
  findings: TestFinding[];
  /** Test page of the run that found them; the re-test adds a section to it. */
  pageUrl?: string;
}

export interface Flow {
  id: string;
  createdAt: number;
  updatedAt: number;
  name: string;
  status: FlowStatus;
  area: string;
  story: { id: number; title: string; url?: string };
  tasks: FlowTask[];
  templateId?: string;
  /** Template steps the flow was built from; rebuilt from the steps for older flows. */
  template?: TemplateStep[];
  prMode?: PrMode;
  model?: string;
  /** Fix PR review comments and push automatically. */
  autopilot: boolean;
  /** Merge the PR when the merge rule is met. */
  autoMerge: boolean;
  /** The story was set to Active and assigned to you when the flow started. */
  storyPickedUp?: boolean;
  /** Pull request opened outside Orrery that the flow takes to ready to merge; such a flow has no work item. */
  pr?: { url: string; title: string; repo: { name: string; url: string } };
  /** Fix cycles started from technical test findings, oldest first. */
  fixes?: FlowFix[];
  steps: FlowStep[];
  events: { at: number; text: string; level?: 'info' | 'warn' | 'error' }[];
}

const PR_KINDS: StepKind[] = ['pr-review', 'merge'];

const FA_TEST = /^fa tests?( \(staging\))?$/i;

/** Story tasks that track the process, with the story step that covers them (none for bookkeeping tasks). */
const PROCESS_TASKS: [RegExp, StepKind | undefined][] = [
  [/^(fa\/)?technical tests?( \(dev\))?$/i, 'technical-test'],
  // Never a flow step: the FA test is done by hand.
  [FA_TEST, undefined],
  [/^deploy (to )?dev$/i, 'wait-dev'],
  [/^deploy (to )?(stg|staging)$/i, 'deploy-stg'],
  [/^deploy (to )?(prd|prod|production)$/i, 'deploy-prd'],
  [/^(tasking|non[- ]functional requirements|done)$/i, undefined],
];

/** A process task is never coded: a step of its own kind (technical test, deploy...) covers it. */
export const isProcessTask = (title: string): boolean => PROCESS_TASKS.some(([re]) => re.test(title.trim()));

/** Step kind that covers a process task. */
export const processStepOf = (title: string): StepKind | undefined => PROCESS_TASKS.find(([re]) => re.test(title.trim()))?.[1];

export const isFaTestTask = (title: string): boolean => FA_TEST.test(title.trim());

/** Order process steps run in, after the coding. */
const PROCESS_ORDER: StepKind[] = ['wait-dev', 'technical-test', 'deploy-stg', 'deploy-prd'];

/** Single pull request mode: the PR steps leave the per-task block and run once, after an open-pr step, for the whole story. */
export function singlePrTemplate(steps: TemplateStep[]): TemplateStep[] {
  const at = steps.findIndex((s) => s.kind === 'implement' && s.scope === 'each-task');
  if (at < 0) {
    return steps;
  }
  let start = at;
  while (start > 0 && steps[start - 1].scope === 'each-task') {
    start--;
  }
  let end = at;
  while (end < steps.length && steps[end].scope === 'each-task') {
    end++;
  }
  const block = steps.slice(start, end);
  // From the first PR step on (PR review > Test locally > Merge), the block runs once for the story's pull request.
  const firstPr = block.findIndex((s) => PR_KINDS.includes(s.kind));
  const coding = firstPr < 0 ? block : block.slice(0, firstPr);
  const review = firstPr < 0 ? [] : block.slice(firstPr);
  return [
    ...steps.slice(0, start),
    ...coding,
    { kind: 'open-pr', scope: 'once' },
    ...review.map((s) => ({ kind: s.kind, scope: 'once' as const })),
    ...steps.slice(end),
  ];
}

/** Template of a flow: the one it was created with, or rebuilt from its steps (each-task kinds first, then the story steps). */
export function templateOf(f: Pick<Flow, 'template' | 'steps' | 'story'>): TemplateStep[] {
  if (f.template?.length) {
    return f.template;
  }
  const unique = (kinds: StepKind[]): StepKind[] => [...new Set(kinds)];
  return [
    ...unique(f.steps.filter((s) => s.taskId !== f.story.id).map((s) => s.kind)).map((kind) => ({ kind, scope: 'each-task' as const })),
    ...unique(f.steps.filter((s) => s.taskId === f.story.id && s.kind !== 'open-pr').map((s) => s.kind)).map((kind) => ({ kind, scope: 'once' as const })),
  ];
}

/** Identity of a step across edits of the flow. */
export const stepKey = (s: Pick<FlowStep, 'kind' | 'taskId' | 'state'>): string =>
  `${s.kind}:${s.taskId ?? ''}${s.state?.fix ? `:fix${String(s.state.fix)}` : ''}`;

/** Fix cycles a technical test can start before its findings must be accepted or skipped. */
export const MAX_TEST_FIX_CYCLES = 2;

/**
 * Steps of a fix cycle, run right after the technical test that found the issues: the fix task is coded and merged
 * like a task of the template (only the PR steps the template has), then dev is awaited and the failed cases re-tested.
 */
export function fixCycleSteps(template: TemplateStep[], test: Pick<FlowStep, 'taskId' | 'state'>, fixTaskId: number, cycle: number): FlowStep[] {
  const kinds = new Set(template.map((t) => t.kind));
  const make = (kind: StepKind, taskId: number | undefined, title: string, state: Record<string, unknown> = {}): FlowStep => ({
    id: newId(),
    kind,
    taskId,
    title,
    status: 'pending',
    runIds: [],
    state: { ...state, fix: cycle },
  });
  const workItemId = test.state?.workItemId;

  return [
    make('implement', fixTaskId, `Fix ${cycle}: implement #${fixTaskId}`),
    ...(['pr-review', 'merge'] as const).filter((k) => kinds.has(k)).map((k) => make(k, fixTaskId, `Fix ${cycle}: ${STEP_KINDS[k].label} #${fixTaskId}`)),
    ...(kinds.has('wait-dev') ? [make('wait-dev', test.taskId, `Fix ${cycle}: ${STEP_KINDS['wait-dev'].label}`)] : []),
    make('technical-test', test.taskId, `Re-test ${cycle} (DEV)`, workItemId !== undefined ? { workItemId, workItemTitle: test.state?.workItemTitle } : {}),
  ];
}

/**
 * Expands a template for a story: each run of consecutive each-task steps is repeated per task, in task order.
 * Process tasks (Technical test, Deploy to stg...) are not coded: after the first block they get one step of their kind,
 * unless the template already has that step for the story, which then covers them.
 */
export function expandTemplate(steps: TemplateStep[], tasks: FlowTask[], storyId: number, prMode: PrMode = 'per-task'): FlowStep[] {
  if (prMode === 'single') {
    steps = singlePrTemplate(steps);
  }
  const out: FlowStep[] = [];
  const make = (kind: StepKind, taskId: number, title: string): FlowStep => ({ id: newId(), kind, taskId, title, status: 'pending', runIds: [] });
  const storyKinds = new Set(steps.filter((s) => s.scope === 'once').map((s) => s.kind));
  const processSteps = tasks
    .map((t) => ({ t, kind: processStepOf(t.title) }))
    .filter((x): x is { t: FlowTask; kind: StepKind } => !!x.kind && !storyKinds.has(x.kind))
    .sort((a, b) => PROCESS_ORDER.indexOf(a.kind) - PROCESS_ORDER.indexOf(b.kind))
    .map(({ t, kind }) => make(kind, t.id, `${STEP_KINDS[kind].label} #${t.id}`));
  // Process steps join the story's process steps in PROCESS_ORDER (after wait-dev, before deploy-stg...).
  const flushBefore = (kind: StepKind): void => {
    const at = PROCESS_ORDER.indexOf(kind);
    while (processSteps.length && PROCESS_ORDER.indexOf(processSteps[0].kind) < at) {
      out.push(processSteps.shift()!);
    }
  };
  for (let i = 0; i < steps.length;) {
    if (steps[i].scope === 'once') {
      if (PROCESS_ORDER.includes(steps[i].kind)) {
        flushBefore(steps[i].kind);
      }
      out.push(make(steps[i].kind, storyId, STEP_KINDS[steps[i].kind].label));
      i++;
      continue;
    }
    const block: TemplateStep[] = [];
    while (i < steps.length && steps[i].scope === 'each-task') {
      block.push(steps[i++]);
    }
    for (const t of tasks.filter((x) => !isProcessTask(x.title))) {
      for (const s of block) {
        out.push(make(s.kind, t.id, `${STEP_KINDS[s.kind].label} #${t.id}`));
      }
    }
  }
  out.push(...processSteps);

  return out;
}
