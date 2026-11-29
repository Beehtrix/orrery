/**
 * Flows: a story's tasks taken from implementation to staging step by step. The engine below advances each flow
 * on timers and starts the same scripted agent runs as the Work items page, so step previews show live output.
 */
import type { Flow } from '../../pages/flows/shared';
import type { RunSnapshot } from '../../types';
import { dispatch, DemoHttpError, route } from '../router';
import { getRun, seedRun, setTreeSources, startRun, type Step } from '../runs';
import { AREA_NAME, GITHUB_ORG, ME, PEOPLE, REPOS, STORIES, TASKS, prUrl, wiUrl } from '../world';
import { DAY, emit, HOUR, MINUTE, newId, notify, sleep } from '../util';
import { findItem, implementScript, nextPr, pickUp, recordDeploy, recordMerge, repoOf, seedImplement, seedTest, tasksOf, testScript, transcriptOf, updateItem, workItemMeta, addTask } from './workitems';

type FlowStep = Flow['steps'][number];
type StepKind = FlowStep['kind'];
type StepStatus = FlowStep['status'];
type TemplateStep = NonNullable<Flow['template']>[number];
type TestFinding = NonNullable<NonNullable<FlowStep['state']>['findings']>[number];
type PrMode = NonNullable<Flow['prMode']>;
type StoredStep = Omit<FlowStep, 'runs'> & { runIds: string[] };
type DemoFlow = Omit<Flow, 'steps' | 'workItemUrls'> & { steps: StoredStep[] };

interface FlowTemplate {
  id: string;
  name: string;
  steps: TemplateStep[];
  builtIn?: boolean;
}

const STEP_KINDS: Record<StepKind, { label: string; scopes: TemplateStep['scope'][]; description: string }> = {
  implement: { label: 'Implement', scopes: ['each-task'], description: 'Copilot codes the task, reviews it and opens the pull request.' },
  'pr-review': { label: 'PR review', scopes: ['each-task'], description: 'Waits for approvals and checks; auto-pilot fixes review comments when on.' },
  merge: { label: 'Merge', scopes: ['each-task'], description: 'Merges when approved, green and without unresolved threads (auto-merge), or waits for you.' },
  'open-pr': { label: 'Open pull request', scopes: [], description: 'Pushes the story branch and opens one pull request for all its tasks.' },
  'test-local': { label: 'Test locally', scopes: ['each-task', 'once'], description: 'Builds and runs the feature branch in the container and tests it end to end.' },
  'wait-dev': { label: 'Wait for dev deploy', scopes: ['once', 'each-task'], description: 'Waits until gitops-config dev has the merged tag and Datadog dev logs show it.' },
  'technical-test': { label: 'Technical test (DEV)', scopes: ['once', 'each-task'], description: 'Runs the Technical test on DEV and documents it in Confluence.' },
  'deploy-stg': { label: 'Deploy to staging', scopes: ['once'], description: 'Starts the dev-to-stg release; you merge the release PR; waits for the rollout.' },
  'deploy-prd': { label: 'Deploy to production', scopes: ['once'], description: 'Starts the stg-to-prd release; you merge the release PR; waits for the rollout.' },
  approval: { label: 'Wait for my go', scopes: ['once', 'each-task'], description: 'Pauses until you click Continue.' },
};

const BUILT_IN: FlowTemplate[] = [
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
let custom: FlowTemplate[] = [
  {
    id: 'tpl-hotfix',
    name: 'Hotfix: straight to production',
    steps: [
      { kind: 'implement', scope: 'each-task' },
      { kind: 'pr-review', scope: 'each-task' },
      { kind: 'merge', scope: 'each-task' },
      { kind: 'wait-dev', scope: 'once' },
      { kind: 'technical-test', scope: 'once' },
      { kind: 'deploy-stg', scope: 'once' },
      { kind: 'approval', scope: 'once' },
      { kind: 'deploy-prd', scope: 'once' },
    ],
  },
];
const templates = (): FlowTemplate[] => [...BUILT_IN, ...custom];

// ---------- template expansion (as the server's flows/types.ts) ----------

const PR_KINDS: StepKind[] = ['pr-review', 'merge'];
const FA_TEST = /^fa tests?( \(staging\))?$/i;
const PROCESS_TASKS: [RegExp, StepKind | undefined][] = [
  [/^(fa\/)?technical tests?( \(dev\))?$/i, 'technical-test'],
  [FA_TEST, undefined],
  [/^deploy (to )?dev$/i, 'wait-dev'],
  [/^deploy (to )?(stg|staging)$/i, 'deploy-stg'],
  [/^deploy (to )?(prd|prod|production)$/i, 'deploy-prd'],
  [/^(tasking|non[- ]functional requirements|done)$/i, undefined],
];
const isProcessTask = (title: string): boolean => PROCESS_TASKS.some(([re]) => re.test(title.trim()));
const processStepOf = (title: string): StepKind | undefined => PROCESS_TASKS.find(([re]) => re.test(title.trim()))?.[1];
const PROCESS_ORDER: StepKind[] = ['wait-dev', 'technical-test', 'deploy-stg', 'deploy-prd'];

function singlePrTemplate(steps: TemplateStep[]): TemplateStep[] {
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
  const firstPr = block.findIndex((s) => PR_KINDS.includes(s.kind));
  const coding = firstPr < 0 ? block : block.slice(0, firstPr);
  const review = firstPr < 0 ? [] : block.slice(firstPr);
  return [...steps.slice(0, start), ...coding, { kind: 'open-pr', scope: 'once' }, ...review.map((s) => ({ kind: s.kind, scope: 'once' as const })), ...steps.slice(end)];
}

const makeStep = (kind: StepKind, taskId: number | undefined, title: string, state?: StoredStep['state']): StoredStep => ({ id: newId('step'), kind, taskId, title, status: 'pending', runIds: [], state });

function expandTemplate(steps: TemplateStep[], tasks: Flow['tasks'], storyId: number, prMode: PrMode = 'per-task'): StoredStep[] {
  if (prMode === 'single') {
    steps = singlePrTemplate(steps);
  }
  const out: StoredStep[] = [];
  const storyKinds = new Set(steps.filter((s) => s.scope === 'once').map((s) => s.kind));
  const processSteps = tasks
    .map((t) => ({ t, kind: processStepOf(t.title) }))
    .filter((x): x is { t: Flow['tasks'][number]; kind: StepKind } => !!x.kind && !storyKinds.has(x.kind))
    .sort((a, b) => PROCESS_ORDER.indexOf(a.kind) - PROCESS_ORDER.indexOf(b.kind))
    .map(({ t, kind }) => makeStep(kind, t.id, `${STEP_KINDS[kind].label} AB#${t.id}`));
  const flushBefore = (kind: StepKind): void => {
    while (processSteps.length && PROCESS_ORDER.indexOf(processSteps[0].kind) < PROCESS_ORDER.indexOf(kind)) {
      out.push(processSteps.shift()!);
    }
  };
  for (let i = 0; i < steps.length; ) {
    if (steps[i].scope === 'once') {
      if (PROCESS_ORDER.includes(steps[i].kind)) {
        flushBefore(steps[i].kind);
      }
      out.push(makeStep(steps[i].kind, storyId, STEP_KINDS[steps[i].kind].label));
      i++;
      continue;
    }
    const block: TemplateStep[] = [];
    while (i < steps.length && steps[i].scope === 'each-task') {
      block.push(steps[i++]);
    }
    for (const t of tasks.filter((x) => !isProcessTask(x.title))) {
      for (const s of block) {
        out.push(makeStep(s.kind, t.id, `${STEP_KINDS[s.kind].label} AB#${t.id}`));
      }
    }
  }
  out.push(...processSteps);
  return out;
}

function fixCycleSteps(template: TemplateStep[], test: StoredStep, fixTaskId: number, cycle: number): StoredStep[] {
  const kinds = new Set(template.map((t) => t.kind));
  return [
    makeStep('implement', fixTaskId, `Fix ${cycle}: implement AB#${fixTaskId}`, { fix: cycle }),
    ...PR_KINDS.filter((k) => kinds.has(k)).map((k) => makeStep(k, fixTaskId, `Fix ${cycle}: ${STEP_KINDS[k].label} AB#${fixTaskId}`, { fix: cycle })),
    ...(kinds.has('wait-dev') ? [makeStep('wait-dev', test.taskId, `Fix ${cycle}: ${STEP_KINDS['wait-dev'].label}`, { fix: cycle })] : []),
    makeStep('technical-test', test.taskId, `Re-test ${cycle} (DEV)`, { fix: cycle }),
  ];
}

const stepKey = (s: StoredStep): string => `${s.kind}:${s.taskId ?? ''}${s.state?.fix ? `:fix${s.state.fix}` : ''}`;

// ---------- state ----------

const flows = new Map<string, DemoFlow>();
const TERMINAL: StepStatus[] = ['done', 'skipped'];
const ENDED = ['done', 'failed', 'stopped', 'idle'];
/** Script speed inside flows: a whole story should take a couple of minutes. */
const K = 0.35;
/** Flows that wait longer for the human reviewer, so the seeded one stays interesting for a while. */
const slow = new Set<string>();

function view(f: DemoFlow): Flow {
  const ids = [f.story.id, ...f.tasks.map((t) => t.id), ...(f.fixes ?? []).map((x) => x.taskId), ...f.steps.map((s) => s.taskId ?? 0)].filter((id) => id > 0);
  return {
    ...f,
    template: f.template ?? [],
    workItemUrls: f.pr ? {} : Object.fromEntries(ids.map((id) => [id, wiUrl(id)])),
    steps: f.steps.map(({ runIds, ...s }) => ({
      ...s,
      runs: runIds.map((id) => {
        const r = getRun(id);
        return r ? { id, kind: r.kind, status: r.status, title: r.title, progress: r.meta.progress?.text } : { id, kind: 'unknown', status: 'unknown', title: id };
      }),
    })),
  };
}

function save(f: DemoFlow): DemoFlow {
  f.updatedAt = Date.now();
  emit('flow', { id: f.id, status: f.status });
  return f;
}

function log(f: DemoFlow, text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  f.events.push({ at: Date.now(), text, level });
}

function flowNotify(f: DemoFlow, kind: 'flow' | 'prReady' | 'deployment', title: string, body: string): void {
  notify({ kind, title, body, link: `/flows/${f.id}`, tag: `flow-${f.id}` });
}

const need = (id: string): DemoFlow => {
  const f = flows.get(id);
  if (!f) {
    throw new DemoHttpError(404, 'Flow not found.');
  }
  return f;
};

const needStep = (f: DemoFlow, id: string): StoredStep => {
  const s = f.steps.find((x) => x.id === id);
  if (!s) {
    throw new DemoHttpError(404, 'Step not found.');
  }
  return s;
};

const repoFor = (f: DemoFlow, taskId?: number): string =>
  f.tasks.find((t) => t.id === taskId)?.repo ?? f.fixes?.find((x) => x.taskId === taskId)?.repo ?? f.pr?.repo.name ?? f.tasks[0]?.repo ?? repoOf(taskId ?? 0);
const prLabel = (url?: string): string => (url ? url.replace(/^https:\/\/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+).*$/, '$1#$2') : 'the pull request');

// ---------- engine ----------

class Cancelled extends Error {}
const tokens = new Map<string, number>();
const driving = new Set<string>();

interface Ctx {
  f: DemoFlow;
  step: StoredStep;
  alive: () => boolean;
  wait: (ms: number) => Promise<void>;
  until: (cond: () => boolean) => Promise<void>;
  run: (snapshot: RunSnapshot) => Promise<RunSnapshot>;
  progress: (summary: string | undefined, items: NonNullable<FlowStep['progress']>['items']) => void;
}

const cancel = (step: StoredStep): void => void tokens.set(step.id, (tokens.get(step.id) ?? 0) + 1);

function makeCtx(f: DemoFlow, step: StoredStep, token: number): Ctx {
  const alive = (): boolean => tokens.get(step.id) === token && flows.has(f.id) && f.status !== 'stopped';
  const wait = async (ms: number): Promise<void> => {
    let left = ms;
    while (left > 0) {
      await sleep(250);
      if (!alive()) {
        throw new Cancelled();
      }
      if (f.status !== 'paused') {
        left -= 250;
      }
    }
  };
  return {
    f,
    step,
    alive,
    wait,
    until: async (cond) => {
      while (!cond()) {
        await wait(500);
      }
    },
    run: async (snapshot) => {
      step.runIds.push(snapshot.id);
      save(f);
      while (!ENDED.includes(getRun(snapshot.id)?.status ?? 'done')) {
        await wait(500);
      }
      const r = getRun(snapshot.id);
      if (!r || r.status !== 'done') {
        throw new Error(`The agent run ended ${r?.status ?? 'deleted'}.`);
      }
      return r;
    },
    progress: (summary, items) => {
      step.progress = { summary, items, at: Date.now() };
      save(f);
    },
  };
}

function kick(f: DemoFlow): void {
  if (f.status !== 'running' || !flows.has(f.id)) {
    return;
  }
  const step = f.steps.find((s) => !TERMINAL.includes(s.status));
  if (!step) {
    f.status = 'done';
    log(f, 'All steps are done.');
    save(f);
    flowNotify(f, 'flow', `${f.name}: done`, 'Every step of the flow is done.');
    return;
  }
  if (step.status === 'attention' || step.status === 'failed') {
    f.status = 'attention';
    save(f);
  } else if (!driving.has(step.id)) {
    void drive(f, step);
  }
}

async function drive(f: DemoFlow, step: StoredStep): Promise<void> {
  cancel(step);
  const token = tokens.get(step.id)!;
  driving.add(step.id);
  const ctx = makeCtx(f, step, token);
  try {
    step.status = 'running';
    step.startedAt ??= Date.now();
    step.error = undefined;
    log(f, `${step.title}: started.`);
    save(f);
    await DRIVERS[step.kind](ctx);
    if (ctx.alive()) {
      step.status = 'done';
      step.endedAt = Date.now();
      step.progress = undefined;
      log(f, `${step.title}: done.`);
      if (f.status === 'attention') {
        f.status = 'running';
      }
      save(f);
    }
  } catch (e) {
    if (!(e instanceof Cancelled) && ctx.alive()) {
      step.status = 'failed';
      step.error = (e as Error).message;
      f.status = 'attention';
      log(f, `${step.title}: ${step.error}`, 'error');
      save(f);
      flowNotify(f, 'flow', `${f.name}: needs you`, `${step.title} failed: ${step.error}`);
    }
  } finally {
    if (tokens.get(step.id) === token) {
      driving.delete(step.id);
    }
  }
  if (tokens.get(step.id) === token) {
    kick(f);
  }
}

/** Marks a step done from outside its driver (user action), then moves on. */
function finish(f: DemoFlow, step: StoredStep, detail?: string): void {
  cancel(step);
  driving.delete(step.id);
  step.status = 'done';
  step.endedAt = Date.now();
  step.progress = undefined;
  if (detail) {
    step.detail = detail;
  }
  if (f.status === 'attention') {
    f.status = 'running';
  }
  save(f);
  kick(f);
}

function stopRuns(step: StoredStep): void {
  for (const id of step.runIds) {
    const r = getRun(id);
    if (r && !ENDED.includes(r.status)) {
      void dispatch('POST', `/api/runs/${id}/stop`).catch(() => undefined);
    }
  }
}

function sharePr(f: DemoFlow, from: StoredStep, url: string): void {
  from.prUrl = url;
  const at = f.steps.indexOf(from);
  f.steps.slice(at + 1).forEach((s) => {
    if (s.taskId === from.taskId && ['pr-review', 'merge', 'test-local', 'open-pr'].includes(s.kind) && !TERMINAL.includes(s.status)) {
      s.prUrl = url;
    }
  });
}

function itemFor(f: DemoFlow, taskId?: number): NonNullable<ReturnType<typeof findItem>> {
  const w = findItem(taskId ?? f.story.id) ?? findItem(f.story.id);
  if (w) {
    return w;
  }
  return { id: taskId ?? f.story.id, type: 'Task', title: f.story.title, state: 'Active', url: wiUrl(taskId ?? f.story.id), source: 'sprint' };
}

function autopilotScript(f: DemoFlow, step: StoredStep, comments: number): Step[] {
  const repo = repoFor(f, step.taskId);
  const node = repo === 'customer-portal';
  const testCmd = node ? 'npm test -- --run' : 'dotnet test --nologo';
  const sha = Math.random().toString(16).slice(2, 9);
  const notes = [
    `**${PEOPLE[1].name}** on \`${node ? 'src/features/payments/RefundDialog.tsx' : 'src/Payments.Api/Refunds/RefundRequestValidator.cs'}:41\`: "Validate that the refund currency is the payment currency."`,
    `**Copilot** on \`${node ? 'src/api/payments.ts' : 'src/Payments.Domain/Refunds/RefundUseCases.cs'}:88\`: "This log line includes the customer email; log the customer id instead."`,
    '**Copilot**: "The check `build-and-test` failed: `When_Refund_Is_Zero_Then_Rejected` expects 400 but got 422."',
  ].slice(0, comments);
  return [
    { tool: 'pull_request_read', category: 'mcp', detail: `github · ${prLabel(step.prUrl)} reviews, threads and checks`, output: `${comments} unresolved thread(s), checks green`, ms: 700 },
    { say: `**${comments} review comment(s) on ${prLabel(step.prUrl)}**\n\n${notes.map((n, i) => `${i + 1}. ${n}`).join('\n')}` },
    { status: 'fixing' },
    ...notes.map((_, i): Step => ({ tool: 'edit', category: 'edit', detail: i === 0 ? (node ? 'src/features/payments/RefundDialog.tsx' : 'src/Payments.Api/Refunds/RefundRequestValidator.cs') : node ? 'src/api/payments.ts' : 'src/Payments.Domain/Refunds/RefundUseCases.cs', output: '+5 −2', ms: 600 })),
    { console: `$ ${testCmd}\nPassed!  - Failed: 0, Passed: ${node ? 123 : 186}` },
    { tool: testCmd, category: 'shell', output: 'All tests passed', ms: 1100 },
    { tool: 'git push', category: 'shell', detail: `git commit -m "AB#${step.taskId} fix: Address review comments" && git push`, output: `   ${sha.slice(0, 7)}..${sha} AB#${step.taskId} -> AB#${step.taskId}`, ms: 700 },
    { tool: 'add_reply_to_pull_request_comment', category: 'mcp', detail: `github · ${comments} thread(s)`, output: `Replied with the fix commit and resolved ${comments} thread(s)`, ms: 600 },
    { say: `Fixed ${comments === 1 ? 'the comment' : `all ${comments} comments`}, pushed \`${sha}\`, replied on each thread and resolved them.` },
  ];
}

function startAutopilot(f: DemoFlow, step: StoredStep, comments: number): RunSnapshot {
  const w = itemFor(f, step.taskId);
  return startRun({
    kind: 'autopilot',
    title: f.pr ? `Auto-pilot ${prLabel(step.prUrl)}` : `Auto-pilot AB#${w.id} ${w.title}`,
    meta: { ...(f.pr ? {} : workItemMeta(w)), repo: repoFor(f, step.taskId), prUrl: step.prUrl, model: f.model ?? 'claude-sonnet-4.5' },
    script: autopilotScript(f, step, comments),
  });
}

const DRIVERS: Record<StepKind, (c: Ctx) => Promise<void>> = {
  async implement({ f, step, run }) {
    const w = itemFor(f, step.taskId);
    const repo = repoFor(f, step.taskId);
    const single = f.prMode === 'single';
    step.detail = single ? `Copilot codes AB#${w.id} on branch AB#${f.story.id} of ${repo} and reviews it.` : `Copilot codes AB#${w.id} in ${repo}, reviews it and opens the pull request.`;
    pickUp(w.id);
    let script = implementScript(w, repo, { k: K });
    if (single) {
      script = [...script.slice(0, script.findIndex((s) => 'status' in s && s.status === 'publishing')), { say: `Committed on the story branch \`AB#${f.story.id}\`; the pull request opens once every task is coded.` }];
    }
    const r = await run(
      startRun({
        kind: 'implement',
        title: `AB#${w.id} ${w.title}`,
        meta: { ...workItemMeta(w), repo, branch: `AB#${single ? f.story.id : w.id}`, implementMode: 'container', model: f.model ?? 'claude-sonnet-4.5' },
        script,
      }),
    );
    if (r.meta.prUrl) {
      sharePr(f, step, r.meta.prUrl);
      log(f, `AB#${w.id}: pull request ${r.meta.prUrl} opened.`);
      updateItem(w.id, { state: 'Code Review' });
    }
  },

  async 'open-pr'({ f, step, run }) {
    const repo = repoFor(f, f.tasks[0]?.id);
    const pr = nextPr(repo);
    const story = itemFor(f, f.story.id);
    step.detail = `Pushing branch AB#${f.story.id} and opening one pull request for ${f.tasks.length} tasks.`;
    await run(
      startRun({
        kind: 'publish',
        title: `Pull request AB#${story.id} ${story.title}`,
        meta: { ...workItemMeta(story), repo, branch: `AB#${story.id}`, prUrl: pr },
        script: [
          { tool: 'git push', category: 'shell', detail: `git push -u origin AB#${story.id}`, output: `To github.com:${GITHUB_ORG}/${repo}.git\n * [new branch]      AB#${story.id} -> AB#${story.id}`, ms: 600 },
          { tool: 'create_pull_request', category: 'mcp', detail: `github · ${repo}: AB#${story.id} ${story.title}`, output: pr, ms: 700 },
          { say: `Opened [${prLabel(pr)}](${pr}) with ${f.tasks.map((t) => `AB#${t.id}`).join(', ')}.` },
        ],
      }),
    );
    sharePr(f, step, pr);
    f.tasks.forEach((t) => updateItem(t.id, { state: 'Code Review' }));
  },

  async 'pr-review'({ f, step, wait, until, run, progress }) {
    const checks = `${step.prUrl ?? ''}/checks`;
    const reviewer = PEOPLE[1].name;
    step.status = 'waiting';
    step.detail = `Waiting for the checks, the Copilot review and an approval on ${prLabel(step.prUrl)}.`;
    progress('Checks 1 of 3 running', [
      { label: 'build-and-test', state: 'running', detail: 'in progress', url: checks },
      { label: 'Copilot review', state: 'queued', detail: 'requested' },
      { label: 'Approval', state: 'queued', detail: '1 required' },
    ]);
    await wait(3500);
    const isFirst = f.steps.filter((s) => s.kind === 'pr-review').indexOf(step) === 0;
    const comments = f.pr ? 3 : isFirst ? 2 : 0;
    progress(comments ? `Copilot left ${comments} comment(s)` : 'Checks green', [
      { label: 'build-and-test', state: 'success', detail: 'passed in 4m 12s', url: checks },
      { label: 'Copilot review', state: comments ? 'failure' : 'success', detail: comments ? `${comments} comment(s)` : 'no comments' },
      { label: 'Approval', state: 'queued', detail: `${reviewer} requested` },
    ]);
    if (comments) {
      if (!f.autopilot) {
        step.status = 'attention';
        step.detail = `${comments} unresolved review comment(s) on ${prLabel(step.prUrl)}: fix and push, then Mark done (or turn on Auto-pilot and Retry).`;
        f.status = 'attention';
        save(f);
        flowNotify(f, 'flow', `${f.name}: review comments`, step.detail);
        await until(() => false);
      }
      step.status = 'running';
      step.detail = `Auto-pilot fixes the ${comments} review comment(s) and replies on each thread.`;
      save(f);
      await run(startAutopilot(f, step, comments));
      step.status = 'waiting';
      progress('Waiting for an approval', [
        { label: 'build-and-test', state: 'running', detail: 'rerun after the push', url: checks },
        { label: 'Copilot review', state: 'success', detail: 'threads resolved' },
        { label: 'Approval', state: 'queued', detail: `${reviewer} requested` },
      ]);
    }
    await wait(slow.has(f.id) ? 150_000 : 5000);
    progress('Approved', [
      { label: 'build-and-test', state: 'success', detail: 'passed', url: checks },
      { label: 'Copilot review', state: 'success', detail: 'no open thread' },
      { label: 'Approval', state: 'success', detail: `approved by ${reviewer}` },
    ]);
    log(f, `${prLabel(step.prUrl)} approved by ${reviewer}.`);
    await wait(800);
  },

  async 'test-local'({ f, step, run }) {
    const w = itemFor(f, step.taskId);
    const repo = repoFor(f, step.taskId);
    step.detail = `Runs branch AB#${f.prMode === 'single' ? f.story.id : w.id} of ${repo} in the container and tests it with curl and Playwright.`;
    await run(
      startRun({
        kind: 'test',
        title: `Local test AB#${w.id} ${w.title}`,
        meta: { ...workItemMeta(w), environment: 'local', repo },
        script: testScript(w, 'local', { k: K, repo }),
      }),
    );
  },

  async merge({ f, step, wait, until, progress }) {
    step.status = 'waiting';
    progress('Ready to merge', [
      { label: 'Checks', state: 'success', detail: 'all green' },
      { label: 'Approvals', state: 'success', detail: '1 of 1' },
      { label: 'Threads', state: 'success', detail: 'none unresolved' },
    ]);
    if (!f.autoMerge) {
      step.detail = `${prLabel(step.prUrl)} is approved and green: click Merge, or turn on Auto-merge.`;
      f.status = 'attention';
      save(f);
      flowNotify(f, 'prReady', `${f.name}: ready to merge`, step.prUrl ?? step.title);
      await until(() => f.autoMerge);
      f.status = 'running';
    }
    step.state = { ...step.state, queued: true };
    step.detail = `${prLabel(step.prUrl)} is in the merge queue.`;
    progress('Merge queue: position 1 of 2', [{ label: 'merge_group build-and-test', state: 'running', detail: 'in progress' }]);
    await wait(4500);
    merged(f, step);
  },

  async 'wait-dev'({ f, step, wait, progress }) {
    const repos = [...new Set(f.tasks.map((t) => t.repo))];
    step.status = 'waiting';
    step.detail = 'Waiting for gitops-config dev to roll out the merged tags and for Datadog dev logs to show them.';
    progress('Rolling out on dev', [
      ...repos.map((r) => ({ label: `${r} (dev)`, state: 'running' as const, detail: 'image tag updated, pods rolling' })),
      { label: 'Datadog dev logs', state: 'queued' as const, detail: 'waiting for the new version' },
    ]);
    await wait(4500);
    progress('Live on dev', [
      ...repos.map((r) => ({ label: `${r} (dev)`, state: 'success' as const, detail: '3/3 pods ready' })),
      { label: 'Datadog dev logs', state: 'success' as const, detail: 'new version serving traffic, no new errors', url: `https://datadog.contoso.example/logs?query=${encodeURIComponent(`env:dev service:${repos[0] ?? 'payments-api'}`)}` },
    ]);
    await wait(1000);
  },

  async 'technical-test'({ f, step, run }) {
    const target = (step.taskId !== f.story.id && step.taskId && findItem(step.taskId)) || tasksOf(f.story.id).find((t) => /^(fa\/)?technical tests?\b/i.test(t.title)) || itemFor(f, f.story.id);
    const label = step.state?.fix ? `Re-test ${step.state.fix}: Technical test` : 'Technical test';
    step.detail = `Runs the test cases of AB#${f.story.id} on DEV and documents them in Confluence.`;
    pickUp(target.id);
    const r = await run(
      startRun({
        kind: 'test',
        title: `${label} AB#${target.id} ${target.title}`,
        meta: { ...workItemMeta(target), environment: 'dev' },
        script: testScript(target, 'dev', { k: K }),
      }),
    );
    step.state = { ...step.state, pageUrl: r.meta.pageUrl };
    if (target.type === 'Task') {
      updateItem(target.id, { state: 'Closed', remainingWork: 0, completedWork: target.originalEstimate ?? 2 });
    }
  },

  async 'deploy-stg'(c) {
    await deploy(c, 'stg');
  },

  async 'deploy-prd'(c) {
    await deploy(c, 'prd');
  },

  async approval({ f, step, until }) {
    step.status = 'waiting';
    step.detail = 'Waiting for your go: click Continue.';
    f.status = 'attention';
    save(f);
    flowNotify(f, 'flow', `${f.name}: waiting for your go`, step.title);
    await until(() => false);
  },
};

let releasePr = 1290;

async function deploy({ f, step, wait, progress }: Ctx, env: 'stg' | 'prd'): Promise<void> {
  const from = env === 'stg' ? 'dev' : 'stg';
  const repos = [...new Set(f.tasks.map((t) => t.repo))];
  const pr = prUrl('gitops-config', ++releasePr);
  step.status = 'waiting';
  step.detail = `Release ${from} → ${env} started; the release PR waits for your merge in gitops-config.`;
  progress('Release PR open', [
    { label: `gitops-config#${releasePr}`, state: 'running', detail: `${from} → ${env}: ${repos.join(', ')}`, url: pr },
    { label: `Argo CD ${env}`, state: 'queued', detail: 'waiting for the merge' },
  ]);
  await wait(4000);
  progress(`Rolling out on ${env}`, [
    { label: `gitops-config#${releasePr}`, state: 'success', detail: `merged by ${ME.name}`, url: pr },
    { label: `Argo CD ${env}`, state: 'running', detail: 'syncing' },
  ]);
  await wait(4000);
  recordDeploy(f.story.id, env);
  tasksOf(f.story.id)
    .filter((t) => (env === 'stg' ? /^deploy (to )?(stg|staging)$/i : /^deploy (to )?(prd|prod|production)$/i).test(t.title))
    .forEach((t) => updateItem(t.id, { state: 'Closed', remainingWork: 0, completedWork: 0.5 }));
  if (env === 'stg') {
    updateItem(f.story.id, { state: 'Resolved' });
  }
  log(f, `${repos.join(', ')} live on ${env === 'stg' ? 'staging' : 'production'}.`);
  flowNotify(f, 'deployment', `${repos.join(', ')} on ${env === 'stg' ? 'staging' : 'production'}`, f.name);
}

function merged(f: DemoFlow, step: StoredStep): void {
  step.state = { ...step.state, queued: false };
  step.detail = `${prLabel(step.prUrl)} merged.`;
  const repo = repoFor(f, step.taskId);
  recordMerge(f.story.id, repo);
  const ids = f.prMode === 'single' && step.taskId === f.story.id ? f.tasks.map((t) => t.id) : [step.taskId ?? 0];
  for (const id of ids) {
    const w = findItem(id);
    if (w && w.type === 'Task') {
      updateItem(id, { state: 'Closed', remainingWork: 0, completedWork: w.completedWork ?? w.originalEstimate });
    }
  }
  log(f, `${prLabel(step.prUrl)} merged into main.`);
}

// ---------- seeding ----------

function seedFlow(input: {
  story: { id: number; title: string };
  tasks: Flow['tasks'];
  createdAt: number;
  status: Flow['status'];
  autopilot?: boolean;
  autoMerge?: boolean;
  template?: string;
}): DemoFlow {
  const template = templates().find((t) => t.id === (input.template ?? 'standard'))!.steps;
  const f: DemoFlow = {
    id: newId('flow'),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    name: `AB#${input.story.id} ${input.story.title}`,
    status: input.status,
    area: AREA_NAME,
    story: { ...input.story, url: wiUrl(input.story.id) },
    tasks: input.tasks,
    template,
    prMode: 'per-task',
    model: 'claude-sonnet-4.5',
    autopilot: input.autopilot ?? true,
    autoMerge: input.autoMerge ?? true,
    steps: expandTemplate(template, input.tasks, input.story.id),
    events: [{ at: input.createdAt, text: `Flow started with ${input.tasks.length} task(s) (Standard: tasks to staging); auto-pilot on, auto-merge ${input.autoMerge === false ? 'off' : 'on'}.`, level: 'info' }],
  };
  flows.set(f.id, f);
  return f;
}

/** Fills a finished step with its runs and times, for history. */
function doneStep(f: DemoFlow, kind: StepKind, taskId: number, at: number, extra: Partial<StoredStep> = {}): StoredStep {
  const s = f.steps.find((x) => x.kind === kind && x.taskId === taskId && x.status === 'pending')!;
  Object.assign(s, { status: 'done', startedAt: at - 6 * MINUTE, endedAt: at }, extra);
  f.events.push({ at, text: `${s.title}: done.`, level: 'info' });
  return s;
}

function seedAutopilot(f: DemoFlow, step: StoredStep, at: number): string {
  const w = itemFor(f, step.taskId);
  const { transcript } = transcriptOf(autopilotScript(f, step, 2), at - 5 * MINUTE);
  return seedRun({ kind: 'autopilot', title: `Auto-pilot AB#${w.id} ${w.title}`, status: 'done', at, transcript, meta: { ...workItemMeta(w), repo: repoFor(f, step.taskId), prUrl: step.prUrl, endedAt: at } }).id;
}

function seedTaskBlock(f: DemoFlow, taskId: number, at: number): void {
  const w = findItem(taskId)!;
  const repo = repoFor(f, taskId);
  const impl = seedImplement(w, repo, at);
  const pr = impl.meta.prUrl;
  doneStep(f, 'implement', taskId, at, { runIds: [impl.id], prUrl: pr, detail: `Copilot coded AB#${taskId} in ${repo} and opened the pull request.` });
  const review = doneStep(f, 'pr-review', taskId, at + 40 * MINUTE, { prUrl: pr, detail: `${prLabel(pr)} approved by ${PEOPLE[1].name}.` });
  review.runIds.push(seedAutopilot(f, review, at + 25 * MINUTE));
  const local = seedTest(w, 'local', at + 55 * MINUTE);
  doneStep(f, 'test-local', taskId, at + 55 * MINUTE, { runIds: [local.id], prUrl: pr });
  doneStep(f, 'merge', taskId, at + 70 * MINUTE, { prUrl: pr, detail: `${prLabel(pr)} merged.`, state: { queued: false } });
}

{
  // Completed: webhook retries, live on staging.
  const at = Date.now() - 3 * DAY;
  const c = seedFlow({ story: STORIES.retries, tasks: [{ id: TASKS.retryPolicy.id, title: TASKS.retryPolicy.title, repo: TASKS.retryPolicy.repo }], createdAt: at, status: 'done' });
  seedTaskBlock(c, TASKS.retryPolicy.id, at + 5 * MINUTE);
  doneStep(c, 'wait-dev', STORIES.retries.id, at + 2 * HOUR, { detail: 'payments-api v2.14.0 live on dev.' });
  const tt = seedTest(findItem(48253)!, 'dev', at + 3 * HOUR);
  doneStep(c, 'technical-test', STORIES.retries.id, at + 3 * HOUR, { runIds: [tt.id], state: { pageUrl: tt.meta.pageUrl } });
  doneStep(c, 'deploy-stg', STORIES.retries.id, at + DAY, { detail: 'payments-api v2.14.0 live on staging.' });
  c.events.push({ at: at + DAY, text: 'All steps are done.', level: 'info' });
  c.updatedAt = at + DAY;

  // Needs you: the technical test of the invoice language found two issues.
  const b0 = Date.now() - DAY - 4 * HOUR;
  const b = seedFlow({
    story: STORIES.invoices,
    tasks: [
      { id: TASKS.invoiceLang.id, title: TASKS.invoiceLang.title, repo: TASKS.invoiceLang.repo },
      { id: TASKS.invoiceBff.id, title: TASKS.invoiceBff.title, repo: TASKS.invoiceBff.repo },
    ],
    createdAt: b0,
    status: 'attention',
  });
  seedTaskBlock(b, TASKS.invoiceLang.id, b0 + 5 * MINUTE);
  seedTaskBlock(b, TASKS.invoiceBff.id, b0 + 2 * HOUR);
  doneStep(b, 'wait-dev', STORIES.invoices.id, b0 + 4 * HOUR, { detail: 'invoice-worker v3.8.1 and billing-bff v1.22.0 live on dev.' });
  const run = seedTest(findItem(48239)!, 'dev', Date.now() - 40 * MINUTE, 'failed');
  const findings: TestFinding[] = [
    {
      id: 'F1',
      title: 'Swiss French customers get the English PDF',
      severity: 'major',
      expected: 'Locale fr-CH falls back to the fr template',
      actual: 'invoice.en used: TemplateSelector tries fr-CH, then en, never fr',
      evidence: `https://datadog.contoso.example/logs?query=${encodeURIComponent('service:invoice-worker env:dev @locale:fr-CH')}`,
    },
    {
      id: 'F2',
      title: 'Thousands separator is a dot in fr-CA amounts',
      severity: 'minor',
      expected: '1 249,00 $',
      actual: '1.249,00 $',
      evidence: 'Screenshot 2 of the test run',
    },
  ];
  const test = b.steps.find((s) => s.kind === 'technical-test')!;
  Object.assign(test, {
    status: 'attention',
    startedAt: Date.now() - 55 * MINUTE,
    runIds: [run.id],
    detail: '2 findings: fix them in a fix cycle or accept them.',
    state: { findings, pageUrl: run.meta.pageUrl },
  });
  b.events.push({ at: Date.now() - 40 * MINUTE, text: 'Technical test (DEV): 2 findings (1 major, 1 minor). Waiting for your decision.', level: 'warn' });
  b.updatedAt = Date.now() - 40 * MINUTE;

  // Running: partial refunds, first task merged, the agent codes the second one.
  const a0 = Date.now() - 95 * MINUTE;
  const a = seedFlow({
    story: STORIES.refunds,
    tasks: [
      { id: TASKS.refundApi.id, title: TASKS.refundApi.title, repo: TASKS.refundApi.repo },
      { id: TASKS.refundUi.id, title: TASKS.refundUi.title, repo: TASKS.refundUi.repo },
    ],
    createdAt: a0,
    status: 'running',
  });
  seedTaskBlock(a, TASKS.refundApi.id, a0 + 3 * MINUTE);
  slow.add(a.id);
  setTimeout(() => kick(a), 1500);
}

setTreeSources({ flows: () => [...flows.values()].filter((f) => f.story.id > 0).map((f) => ({ id: f.id, status: f.status, story: f.story })) });

// ---------- endpoints ----------

const list = (): DemoFlow[] => [...flows.values()].sort((x, y) => y.createdAt - x.createdAt);

route('GET', '/api/flows/templates', () => ({ templates: templates(), kinds: STEP_KINDS }));

route('PUT', '/api/flows/templates', (req) => {
  const name = String(req.body.name ?? '').trim();
  const steps = (Array.isArray(req.body.steps) ? req.body.steps : []) as TemplateStep[];
  if (!name) {
    throw new DemoHttpError(400, 'Name the template.');
  }
  if (!steps.length || steps.some((s) => !STEP_KINDS[s.kind] || !STEP_KINDS[s.kind].scopes.includes(s.scope))) {
    throw new DemoHttpError(400, 'Every step needs a kind and a scope it supports.');
  }
  const existing = custom.find((t) => t.id === req.body.id);
  const t: FlowTemplate = { id: existing?.id ?? newId('tpl'), name, steps: steps.map((s) => ({ kind: s.kind, scope: s.scope })) };
  custom = existing ? custom.map((x) => (x.id === t.id ? t : x)) : [...custom, t];
  return t;
});

route('DELETE', '/api/flows/templates/:id', (req) => {
  custom = custom.filter((t) => t.id !== req.params.id);
  return { ok: true };
});

route('GET', '/api/flows', () => list().map(view));

route('GET', '/api/flows/stories', () => {
  const seen = new Set<number>();
  return list()
    .filter((f) => f.story.id > 0 && !seen.has(f.story.id) && seen.add(f.story.id))
    .map((f) => ({ storyId: f.story.id, id: f.id, status: f.status, done: f.steps.filter((s) => TERMINAL.includes(s.status)).length, total: f.steps.length }));
});

route('GET', '/api/flows/:id', (req) => view(need(req.params.id)));

route('GET', '/api/flows/:id/story-tasks', (req) => {
  const f = need(req.params.id);
  return tasksOf(f.story.id).map((t) => ({ id: t.id, title: t.title, state: t.state }));
});

const cleanTasks = (v: unknown): Flow['tasks'] =>
  (Array.isArray(v) ? (v as { id: unknown; title: unknown; repo: unknown }[]) : [])
    .filter((t) => Number.isInteger(Number(t?.id)) && Number(t.id) > 0)
    .map((t) => ({ id: Number(t.id), title: String(t.title ?? '').slice(0, 300), repo: String(t.repo ?? '') || repoOf(Number(t.id)) }));

function checkTasks(tasks: Flow['tasks'], prMode: PrMode): void {
  if (prMode === 'single' && new Set(tasks.filter((t) => !isProcessTask(t.title)).map((t) => t.repo)).size > 1) {
    throw new DemoHttpError(400, 'One pull request needs all tasks in the same repository; use a pull request per task.');
  }
}

route('POST', '/api/flows', (req) => {
  const b = req.body as Record<string, unknown>;
  const story = (b.story ?? {}) as { id?: unknown; title?: unknown; url?: unknown };
  const storyId = Number(story.id);
  if (!Number.isInteger(storyId) || storyId <= 0) {
    throw new DemoHttpError(400, 'Pick a story.');
  }
  const existing = list().find((f) => f.story.id === storyId);
  if (existing) {
    throw new DemoHttpError(409, `AB#${storyId} already has a flow (${existing.status}): open it, or delete it to start over.`);
  }
  const prMode: PrMode = b.prMode === 'single' ? 'single' : 'per-task';
  const tasks = cleanTasks(b.tasks);
  checkTasks(tasks, prMode);
  const steps = Array.isArray(b.steps) && b.steps.length ? (b.steps as TemplateStep[]) : undefined;
  const template = steps ? { id: undefined, name: 'Custom', steps } : templates().find((t) => t.id === b.templateId);
  if (!template) {
    throw new DemoHttpError(400, 'Pick a template.');
  }
  if (!tasks.length && template.steps.some((s) => s.scope === 'each-task')) {
    throw new DemoHttpError(400, 'Pick at least one task.');
  }
  const title = String(story.title ?? findItem(storyId)?.title ?? `AB#${storyId}`).slice(0, 300);
  const f: DemoFlow = {
    id: newId('flow'),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    name: `AB#${storyId} ${title}`.slice(0, 200),
    status: 'running',
    area: String(b.area ?? AREA_NAME),
    story: { id: storyId, title, url: typeof story.url === 'string' ? story.url : wiUrl(storyId) },
    tasks,
    templateId: template.id,
    template: template.steps,
    prMode,
    model: typeof b.model === 'string' ? b.model : undefined,
    autopilot: b.autopilot === true,
    autoMerge: b.autoMerge === true,
    steps: expandTemplate(template.steps, tasks, storyId, prMode),
    events: [],
  } as DemoFlow;
  log(f, `Flow started with ${tasks.length} task(s) (${template.name}); auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}.`);
  const s = findItem(storyId);
  if (s && /^(new|approved)$/i.test(s.state)) {
    updateItem(storyId, { state: 'Active', assignedTo: s.assignedTo ?? { name: ME.name, email: ME.email } });
    log(f, `AB#${storyId} set to Active.`);
  }
  flows.set(f.id, f);
  save(f);
  setTimeout(() => kick(f), 600);
  return view(f);
});

route('POST', '/api/flows/pull-request', (req) => {
  const url = String(req.body.url ?? '').trim();
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(url);
  if (!m) {
    throw new DemoHttpError(400, 'Paste a GitHub pull request URL (https://github.com/owner/repo/pull/123).');
  }
  const open = list().find((x) => x.pr?.url === url && !['done', 'stopped'].includes(x.status));
  if (open) {
    throw new DemoHttpError(409, `A flow already watches this pull request (${open.status}): open it, or stop it to start over.`);
  }
  const [, owner, repoName, number] = m;
  const configured = REPOS.find((r) => r.url.toLowerCase().endsWith(`github.com/${owner}/${repoName}`.toLowerCase()));
  const repo = configured ? { name: configured.name, url: configured.url } : { name: `${owner}-${repoName}`, url: `https://github.com/${owner}/${repoName}.git` };
  const title = 'Upgrade the PSP SDK to 4.2 and adapt the refund client';
  const step = (kind: StepKind, t: string): StoredStep => ({ ...makeStep(kind, undefined, t), prUrl: url });
  const f: DemoFlow = {
    id: newId('flow'),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    name: `${repoName}#${number} ${title}`,
    status: 'running',
    area: AREA_NAME,
    story: { id: 0, title },
    tasks: [],
    template: [
      { kind: 'pr-review', scope: 'each-task' },
      { kind: 'merge', scope: 'each-task' },
    ],
    model: typeof req.body.model === 'string' ? req.body.model : undefined,
    autopilot: req.body.autopilot !== false,
    autoMerge: req.body.autoMerge === true,
    pr: { url, title, repo },
    steps: [step('pr-review', 'PR review'), step('merge', 'Merge')],
    events: [],
  };
  log(f, `Watching ${url} (${configured ? `repository ${repo.name}` : `${owner}/${repoName}, not in Settings > Repositories`}; auto-pilot ${f.autopilot ? 'on' : 'off'}, auto-merge ${f.autoMerge ? 'on' : 'off'}).`);
  flows.set(f.id, f);
  save(f);
  setTimeout(() => kick(f), 600);
  return view(f);
});

route('PUT', '/api/flows/:id/tasks', (req) => {
  const f = need(req.params.id);
  if (f.pr) {
    throw new DemoHttpError(400, 'A pull request flow has no tasks to edit.');
  }
  const tasks = cleanTasks(req.body.tasks);
  const prMode: PrMode = req.body.prMode === 'single' ? 'single' : req.body.prMode === 'per-task' ? 'per-task' : (f.prMode ?? 'per-task');
  checkTasks(tasks, prMode);
  const busy = f.steps.find((s) => (s.status === 'running' || s.status === 'waiting') && s.taskId !== f.story.id && !tasks.some((t) => t.id === s.taskId));
  if (busy) {
    throw new DemoHttpError(400, `AB#${busy.taskId} has a running step (${busy.title}): stop or skip it first.`);
  }
  const fresh = expandTemplate(f.template ?? BUILT_IN[0].steps, tasks, f.story.id, prMode);
  const old = new Map(f.steps.map((s) => [stepKey(s), s]));
  const started = f.steps.filter((s) => s.status !== 'pending' && !fresh.some((n) => stepKey(n) === stepKey(s)));
  const fixes = f.steps.filter((s) => s.state?.fix && s.status === 'pending');
  f.steps = [...started, ...fresh.map((n) => old.get(stepKey(n)) ?? n), ...fixes.filter((s) => !fresh.some((n) => stepKey(n) === stepKey(s)))];
  f.tasks = tasks;
  f.prMode = prMode;
  log(f, `Flow edited: ${tasks.length} task(s), ${prMode === 'single' ? 'one pull request' : 'a pull request per task'}.`);
  save(f);
  kick(f);
  return view(f);
});

route('PATCH', '/api/flows/:id', (req) => {
  const f = need(req.params.id);
  if (typeof req.body.autopilot === 'boolean') {
    f.autopilot = req.body.autopilot;
    log(f, `Auto-pilot ${f.autopilot ? 'on' : 'off'}.`);
  }
  if (typeof req.body.autoMerge === 'boolean') {
    f.autoMerge = req.body.autoMerge;
    log(f, `Auto-merge ${f.autoMerge ? 'on' : 'off'}.`);
  }
  save(f);
  return view(f);
});

route('POST', '/api/flows/:id/pause', (req) => {
  const f = need(req.params.id);
  if (f.status !== 'running' && f.status !== 'attention') {
    throw new DemoHttpError(400, `The flow is ${f.status}.`);
  }
  f.status = 'paused';
  log(f, 'Paused by you.');
  return view(save(f));
});

route('POST', '/api/flows/:id/resume', (req) => {
  const f = need(req.params.id);
  const waiting = f.steps.find((s) => s.status === 'attention' || s.status === 'failed');
  f.status = waiting ? 'attention' : 'running';
  log(f, 'Resumed.');
  save(f);
  kick(f);
  return view(f);
});

route('POST', '/api/flows/:id/stop', (req) => {
  const f = need(req.params.id);
  for (const s of f.steps.filter((x) => x.status === 'running' || x.status === 'waiting')) {
    cancel(s);
    driving.delete(s.id);
    stopRuns(s);
    s.status = 'pending';
    s.progress = undefined;
    s.detail = 'Stopped by you.';
  }
  f.status = 'stopped';
  log(f, 'Stopped by you.', 'warn');
  return view(save(f));
});

route('DELETE', '/api/flows/:id', (req) => {
  const f = need(req.params.id);
  f.steps.forEach((s) => {
    cancel(s);
    stopRuns(s);
  });
  flows.delete(f.id);
  emit('flow', { id: f.id, deleted: true });
  return { ok: true };
});

route('POST', '/api/flows/:id/steps/:stepId/findings', (req) => {
  const f = need(req.params.id);
  const step = needStep(f, req.params.stepId);
  const findings = step.state?.findings ?? [];
  if (step.kind !== 'technical-test' || step.status !== 'attention' || !findings.length) {
    throw new DemoHttpError(400, 'This step has no findings waiting for a decision.');
  }
  const decisions = (Array.isArray(req.body.decisions) ? req.body.decisions : []) as { id: string; action: 'fix' | 'accept'; reason?: string }[];
  const toFix = findings.filter((x) => decisions.find((d) => d.id === x.id)?.action === 'fix');
  const accepted = findings.filter((x) => !toFix.includes(x));
  for (const a of accepted) {
    const reason = decisions.find((d) => d.id === a.id)?.reason?.trim();
    log(f, `${a.id} accepted${reason ? `: ${reason}` : ''} (commented on AB#${f.story.id}).`);
  }
  if (toFix.length) {
    const cycle = (f.fixes?.length ?? 0) + 1;
    if (cycle > 2) {
      throw new DemoHttpError(400, 'The flow already ran 2 fix cycles: accept the remaining findings, or Skip.');
    }
    const repo = typeof req.body.repo === 'string' && req.body.repo ? req.body.repo : (f.tasks[0]?.repo ?? 'payments-api');
    const fixTask = addTask(f.story.id, `Fix: ${toFix.map((x) => x.title).join('; ')}`.slice(0, 250), 2, repo);
    f.fixes = [...(f.fixes ?? []), { cycle, taskId: fixTask.id, repo, findings: toFix, pageUrl: step.state?.pageUrl }];
    const at = f.steps.indexOf(step);
    f.steps.splice(at + 1, 0, ...fixCycleSteps(f.template ?? BUILT_IN[0].steps, step, fixTask.id, cycle));
    log(f, `Fix cycle ${cycle}: AB#${fixTask.id} created for ${toFix.map((x) => x.id).join(', ')} in ${repo}.`);
  }
  finish(f, step, toFix.length ? `${toFix.length} finding(s) sent to a fix cycle${accepted.length ? `, ${accepted.length} accepted` : ''}.` : `${accepted.length} finding(s) accepted.`);
  return view(f);
});

route('POST', '/api/flows/:id/steps/:stepId/:action', (req) => {
  const f = need(req.params.id);
  const step = needStep(f, req.params.stepId);
  const action = req.params.action;
  const value = typeof req.body.value === 'string' ? req.body.value.trim() : undefined;
  switch (action) {
    case 'skip':
      cancel(step);
      driving.delete(step.id);
      stopRuns(step);
      step.status = 'skipped';
      step.endedAt = Date.now();
      step.progress = undefined;
      log(f, `${step.title}: skipped by you.`);
      if (f.status === 'attention') {
        f.status = 'running';
      }
      save(f);
      kick(f);
      break;
    case 'retry':
      cancel(step);
      driving.delete(step.id);
      stopRuns(step);
      Object.assign(step, { status: 'pending', error: undefined, detail: undefined, progress: undefined, endedAt: undefined, startedAt: undefined, state: step.state?.fix ? { fix: step.state.fix } : undefined });
      log(f, `${step.title}: retried by you.`);
      if (f.status !== 'paused') {
        f.status = 'running';
      }
      save(f);
      kick(f);
      break;
    case 'remove':
      if (step.status !== 'pending') {
        throw new DemoHttpError(400, 'Only a step that did not start can be removed.');
      }
      f.steps = f.steps.filter((s) => s !== step);
      log(f, `${step.title}: removed.`);
      save(f);
      kick(f);
      break;
    case 'continue':
      stopRuns(step);
      log(f, `${step.title}: marked done by you.`);
      finish(f, step);
      break;
    case 'merge':
      if (step.kind !== 'merge' || !step.prUrl) {
        throw new DemoHttpError(400, 'This step has no pull request to merge.');
      }
      merged(f, step);
      finish(f, step);
      break;
    case 'set-pr':
      if (!value || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i.test(value)) {
        throw new DemoHttpError(400, 'Paste a GitHub pull request URL.');
      }
      sharePr(f, step, value);
      log(f, `${step.title}: pull request set to ${value}.`);
      if (step.kind === 'implement' && !TERMINAL.includes(step.status)) {
        stopRuns(step);
        finish(f, step, `Uses ${prLabel(value)}.`);
      } else {
        save(f);
      }
      break;
    default:
      throw new DemoHttpError(400, 'Unknown action');
  }
  return view(f);
});

route('POST', '/api/pr-labels', (req) => {
  const urls = (Array.isArray(req.body.urls) ? (req.body.urls as unknown[]) : []).filter((u): u is string => typeof u === 'string' && /\/pull\/\d+/.test(u));
  const steps = [...flows.values()].flatMap((f) => f.steps);
  const out: Record<string, string> = {};
  for (const url of urls) {
    const mine = steps.filter((s) => s.prUrl === url);
    const merge = mine.find((s) => s.kind === 'merge');
    out[url] = merge?.status === 'done' ? 'merged' : merge?.state?.queued ? 'enqueued' : mine.length ? 'open' : Number(url.split('/').pop()) % 5 === 0 ? 'open' : 'merged';
  }
  return out;
});
