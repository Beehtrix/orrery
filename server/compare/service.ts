import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { type RepoConfig, settings } from '../settings.js';
import { vscodeUrlFor, git, toHostPath } from '../git.js';
import { ACP_AGENTS } from '../engine/agents.js';
import { engineSettings, isAcpEngine } from '../engine/registry.js';
import { bus } from '../events.js';
import { HttpError } from '../http.js';
import { upstream } from '../mcp/upstream.js';
import type { Run } from '../runs/run.js';
import { runs } from '../runs/manager.js';
import { errorMessage, newId, slug } from '../util.js';
import { addedLines, addedLinesInTests, answerMetrics, complexityOf, finalAnswer, parseNumstat, summarizeDiff } from './analysis.js';
import { type CandidateLoad, type CapacityLimits, type CapacityPlan, DEFAULT_LIMITS, canStartNow, estimateLoad, planCapacity, sampleHost } from './capacity.js';
import { type PassResult, combine, confidenceOf, parsePass } from './judging.js';
import { AUTO_ANSWER, CONTINUE_PROMPT, blindLabels, candidatePrompt, judgePrompt } from './prompts.js';
import { CandidateRecorder } from './recorder.js';
import { readCandidateFile, store, writeCandidateFile } from './store.js';
import { CLEAN_ENV, commitAll, exportTree, integrityOf, privateClone, productOnly, shell, verifyResult } from './verify.js';
import { workflowOf } from './workflows.js';
import {
  ACTIVE_CANDIDATE,
  type CandidateRecord,
  type CandidateSpec,
  type ComparisonRecord,
  type ComparisonView,
  type JudgeSpec,
  type Strategy,
  type TaskSpec,
  emptyMetrics,
} from './types.js';

export const MIN_CANDIDATES = 2;
export const MAX_CANDIDATES = 12;
/** Reminders to a candidate that ended its turn before it finished. */
const MAX_REMINDERS = 3;
const POLL_MS = 5000;
/** Questions an agent may ask before the run is stopped: nobody is there to answer. */
const MAX_QUESTIONS = 5;
const MAX_PATCH = 2 * 1024 * 1024;

export interface EngineInfo {
  id: string;
  kind: 'acp' | 'api';
  label: string;
  endpoint?: string;
}

export function engineInfo(id: string): EngineInfo {
  if (isAcpEngine(id)) {
    return { id, kind: 'acp', label: ACP_AGENTS[id].label };
  }
  const conn = engineSettings().apis?.find((c) => `api:${c.id}` === id);
  if (!conn) {
    throw new HttpError(400, `Unknown engine "${id.slice(0, 60)}".`);
  }
  return { id, kind: 'api', label: conn.name, endpoint: conn.endpoint };
}

/** "Claude Code · opus (high)": the name of a candidate in the report. */
export function labelOf(spec: CandidateSpec, task?: TaskSpec): string {
  if (spec.label?.trim()) {
    return spec.label.trim().slice(0, 80);
  }
  const info = engineInfo(spec.engine);
  return `${info.label}${spec.model ? ` · ${spec.model}` : ''}${spec.effort && spec.effort !== 'default' ? ` (${spec.effort})` : ''}${spec.workflow && spec.workflow !== 'none' ? ` + ${workflowOf(spec.workflow, task ?? {})?.label ?? spec.workflow}` : ''}`;
}

export function limits(): CapacityLimits {
  return { ...DEFAULT_LIMITS, ...settings.get<Partial<CapacityLimits>>('compare.limits', {}) };
}

export function loadsFor(specs: CandidateSpec[], task: TaskSpec['kind']): CandidateLoad[] {
  return specs.map((s) => {
    const info = engineInfo(s.engine);
    return estimateLoad({ kind: info.kind, endpoint: info.endpoint, task, label: labelOf(s) });
  });
}

export function requestedConcurrency(strategy: Strategy, count: number, recommended: number, explicit?: number): number {
  if (explicit !== undefined) {
    return Math.max(1, Math.min(count, Math.floor(explicit)));
  }
  return strategy === 'sequential' ? 1 : strategy === 'parallel' ? count : recommended;
}

/** Plans the capacity for a set of candidates: what the machine can take, and what is advised. */
export async function plan(
  specs: CandidateSpec[],
  task: TaskSpec['kind'],
  strategy: Strategy,
  explicit?: number,
): Promise<CapacityPlan & { concurrency: number }> {
  const host = await sampleHost(0);
  const loads = loadsFor(specs, task);
  const lim = limits();
  // Asking with the largest group first tells how many are advised; then the real request is judged.
  const advice = planCapacity(host, loads, loads.length, lim);
  const concurrency = requestedConcurrency(strategy, loads.length, advice.recommended, explicit);
  return { ...planCapacity(host, loads, concurrency, lim), concurrency };
}

interface Active {
  id: string;
  stopped: boolean;
  concurrency: number;
  queue: string[];
  running: Map<string, { load: CandidateLoad; startedAt: number }>;
  loads: Map<string, CandidateLoad>;
  runs: Map<string, Run>;
  judgeRun?: Run;
  pumping: boolean;
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
  finished?: () => void;
}

let checkoutChain: Promise<unknown> = Promise.resolve();
/** Preparing checkouts one at a time: concurrent fetches in one clone fight over its lock files. */
function exclusiveCheckout<T>(work: () => Promise<T>): Promise<T> {
  const next = checkoutChain.then(work, work);
  checkoutChain = next.catch(() => undefined);
  return next;
}

let verifyChain: Promise<unknown> = Promise.resolve();
/** Checks run one at a time: two test suites at once slow each other down and fail on time limits. */
function exclusiveCheck<T>(work: () => Promise<T>): Promise<T> {
  const next = verifyChain.then(work, work);
  verifyChain = next.catch(() => undefined);
  return next;
}

function repoNamed(name: string): RepoConfig {
  const repo = settings.get<RepoConfig[]>('repos', []).find((r) => r.name === name);
  if (!repo) {
    throw new Error(`Repository "${name}" is no longer configured in Settings.`);
  }
  return repo;
}

const judgeable = (c: CandidateRecord): boolean => c.status === 'done' || (c.metrics.diff?.files ?? 0) > 0 || !!c.answerPreview;

class CompareService {
  private readonly active = new Map<string, Active>();
  private shuttingDown = false;

  init(): void {
    const n = store.markInterrupted();
    if (n) {
      console.warn(`${n} model comparison(s) were interrupted by the restart.`);
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const ctl of this.active.values()) {
      clearTimeout(ctl.timer);
    }
  }

  list(): (ComparisonRecord & { candidates: CandidateRecord[] })[] {
    return store.listComparisons().map((c) => ({ ...c, candidates: store.candidates(c.id) }));
  }

  get(id: string): ComparisonView | undefined {
    const c = store.getComparison(id);
    return c ? { ...c, candidates: store.candidates(id) } : undefined;
  }

  private publish(id: string, candidateId?: string): void {
    bus.publish('compare', { id, candidateId });
  }

  private touchCandidate(c: CandidateRecord): void {
    store.saveCandidate(c);
    this.publish(c.comparisonId, c.id);
  }

  // ---------- starting ----------

  async create(input: {
    task: TaskSpec;
    candidates: CandidateSpec[];
    strategy: Strategy;
    concurrency?: number;
    force?: boolean;
    judge?: JudgeSpec;
    timeoutMinutes: number;
  }): Promise<ComparisonView> {
    const { task, strategy } = input;
    const specs = input.candidates;
    const p = await plan(specs, task.kind, strategy, input.concurrency);
    if (p.verdict === 'block') {
      throw new HttpError(409, `Not started: ${p.reasons.join(' ')}`);
    }
    if (p.verdict === 'warn' && !input.force) {
      throw new HttpError(409, `Confirm to start anyway: ${p.reasons.join(' ')}`);
    }
    const id = newId();
    const labels = specs.map((s) => labelOf(s, task));
    const comparison: ComparisonRecord = {
      id,
      title: task.title.slice(0, 200),
      status: 'running',
      task,
      strategy,
      concurrency: p.concurrency,
      timeoutMinutes: input.timeoutMinutes,
      judge: input.judge,
      capacity: { verdict: p.verdict, safeParallel: p.safeParallel, hardLimit: p.hardLimit, reasons: p.reasons, forced: p.verdict === 'warn' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const candidates = specs.map((spec, position): CandidateRecord => {
      const duplicates = labels.filter((l) => l === labels[position]).length > 1;
      return {
        id: `${id}-${position + 1}`,
        comparisonId: id,
        position,
        spec,
        label: duplicates ? `${labels[position]} #${labels.slice(0, position + 1).filter((l) => l === labels[position]).length}` : labels[position],
        status: 'queued',
        engineLabel: engineInfo(spec.engine).label,
        metrics: emptyMetrics(),
        updatedAt: Date.now(),
      };
    });
    store.create(comparison, candidates);
    const ctl: Active = {
      id,
      stopped: false,
      concurrency: p.concurrency,
      queue: candidates.map((c) => c.id),
      running: new Map(),
      loads: new Map(candidates.map((c, i) => [c.id, p.loads[i]])),
      runs: new Map(),
      pumping: false,
      again: false,
    };
    this.active.set(id, ctl);
    this.publish(id);
    void this.drive(ctl);
    return { ...comparison, candidates };
  }

  /** Pins the starting commit and checks the unchanged code, so that a failure can be told from one that was there before. */
  private async baseline(ctl: Active): Promise<void> {
    const cmp = store.getComparison(ctl.id)!;
    const { task } = cmp;
    if (!task.repo) {
      return;
    }
    const clone = await exclusiveCheckout(() => privateClone(repoNamed(task.repo!), 'main'));
    try {
      cmp.baseCommit = clone.commit;
      cmp.baseBranch = clone.base;
      store.saveComparison(cmp);
      if (task.verifyCommand && !ctl.stopped) {
        const r = await verifyResult(clone.dir, clone.commit, clone.commit, { setupCommand: task.setupCommand, verifyCommand: task.verifyCommand });
        cmp.baseline = r.verify;
        store.saveComparison(cmp);
        this.publish(cmp.id);
        if (r.verify && r.verify.command === task.setupCommand && !r.verify.passed) {
          throw new Error(`The setup command fails on the unchanged code, so no candidate could work: ${r.verify.outputTail.slice(-400)}`);
        }
      }
    } finally {
      rmSync(path.dirname(clone.dir), { recursive: true, force: true });
    }
  }

  // ---------- scheduling ----------

  /** Runs until every candidate has finished, starting them as the machine allows, then judges. */
  private async drive(ctl: Active): Promise<void> {
    const done = new Promise<void>((resolve) => (ctl.finished = resolve));
    try {
      await this.baseline(ctl);
    } catch (e) {
      this.skipQueued(ctl, errorMessage(e));
    }
    await this.pump(ctl);
    await done;
    this.active.delete(ctl.id);
    if (this.shuttingDown) {
      return;
    }
    await this.conclude(ctl);
  }

  /** Starts as many queued candidates as the plan and the machine's state allow right now. */
  private async pump(ctl: Active): Promise<void> {
    if (ctl.pumping) {
      ctl.again = true;
      return;
    }
    ctl.pumping = true;
    try {
      do {
        ctl.again = false;
        clearTimeout(ctl.timer);
        if (ctl.stopped) {
          this.skipQueued(ctl, 'Stopped before it started.');
        }
        const host = await sampleHost();
        const lim = limits();
        let waitingReason: string | undefined;
        while (ctl.queue.length && ctl.running.size < ctl.concurrency && !ctl.stopped) {
          const startable = ctl.queue.find((cid) => {
            const verdict = canStartNow(host, ctl.loads.get(cid)!, [...ctl.running.values()], lim);
            waitingReason ??= verdict.reason;
            return verdict.ok;
          });
          if (!startable) {
            break;
          }
          ctl.queue.splice(ctl.queue.indexOf(startable), 1);
          this.start(ctl, startable);
        }
        for (const cid of ctl.queue) {
          const c = store.getCandidate(cid);
          const reason = ctl.running.size >= ctl.concurrency ? `Waiting for a free slot (${ctl.concurrency} at a time).` : waitingReason;
          if (c && c.waiting !== reason) {
            c.waiting = reason;
            this.touchCandidate(c);
          }
        }
        if (ctl.queue.length && !ctl.stopped) {
          ctl.timer = setTimeout(() => void this.pump(ctl), POLL_MS);
        }
      } while (ctl.again);
    } finally {
      ctl.pumping = false;
    }
    if (!ctl.queue.length && !ctl.running.size) {
      ctl.finished?.();
    }
  }

  private skipQueued(ctl: Active, reason: string): void {
    for (const cid of ctl.queue.splice(0)) {
      const c = store.getCandidate(cid);
      if (c) {
        c.status = 'skipped';
        c.waiting = undefined;
        c.error = reason;
        this.touchCandidate(c);
      }
    }
  }

  private start(ctl: Active, candidateId: string): void {
    ctl.running.set(candidateId, { load: ctl.loads.get(candidateId)!, startedAt: Date.now() });
    void this.runCandidate(ctl, candidateId)
      .catch((e) => console.warn(`[compare ${ctl.id}] ${candidateId}: ${errorMessage(e)}`))
      .finally(() => {
        ctl.running.delete(candidateId);
        ctl.runs.delete(candidateId);
        void this.pump(ctl);
      });
  }

  // ---------- one candidate ----------

  private async runCandidate(ctl: Active, candidateId: string): Promise<void> {
    const cand = store.getCandidate(candidateId);
    const cmp = store.getComparison(ctl.id);
    if (!cand || !cmp) {
      return;
    }
    const { task } = cmp;
    const recorder = new CandidateRecorder(cand, () => this.touchCandidate(cand));
    recorder.begin();
    cand.status = 'preparing';
    cand.waiting = undefined;
    recorder.log.write('status', { status: 'preparing', spec: cand.spec });
    this.touchCandidate(cand);

    const needsCheckout = !!task.repo;
    const run = runs.create('compare', `${cand.label}: ${task.title}`.slice(0, 200), {
      engine: cand.spec.engine,
      model: cand.spec.model,
      effort: cand.spec.effort,
      servers: task.kind === 'investigate' ? task.servers.filter((s) => upstream.config(s)?.enabled) : [],
      aliases: runs.aliases(),
      writePolicy: 'deny',
      auto: true,
      comparison: { id: ctl.id, candidateId, role: 'candidate' },
      workItemId: task.workItem?.id,
      workItemTitle: task.workItem?.title,
      workItemUrl: task.workItem?.url,
      workItemType: task.workItem?.type,
      areaName: task.workItem?.area,
      repo: task.repo,
    });
    ctl.runs.set(candidateId, run);
    cand.runId = run.id;
    this.touchCandidate(cand);

    let timedOut = false;
    let answers = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Nobody is there to answer an agent that stops to ask; it is told to assume and go on.
    const asker = setInterval(() => {
      if (run.status === 'needsInput' && run.question && !run.permission) {
        recorder.question(run.question);
        if (++answers > MAX_QUESTIONS) {
          run.push('system', 'The agent kept asking questions that nobody can answer; stopping it.');
          cand.error = 'Stopped: kept asking questions nobody could answer.';
          void run.stop();
        } else {
          run.sendUserMessage(AUTO_ANSWER);
        }
      }
    }, 1000);

    let checkoutDir: string | undefined;
    let finishedWork = false;
    const workflow = workflowOf(cand.spec.workflow, task);
    await runs.execute(
      run,
      async () => {
        run.setStatus('running');
        let branch: string | undefined;
        let baseBranch: string | undefined;
        if (needsCheckout) {
          // Neutral: the name of a model or framework in it would tell the judge and the other candidates.
          branch = `compare/${ctl.id.slice(-8)}-${cand.position + 1}-${slug(task.title).slice(0, 24)}`;
          run.push('system', `Preparing ${task.repo} on branch ${branch}...`);
          recorder.phase('checkout', { repo: task.repo, branch });
          const started = performance.now();
          const clone = await exclusiveCheckout(() => privateClone(repoNamed(task.repo!), branch!, store.getComparison(ctl.id)!.baseCommit));
          checkoutDir = clone.dir;
          baseBranch = clone.base;
          cand.checkoutDir = clone.dir;
          cand.diffBase = clone.commit;
          run.meta.cwd = clone.dir;
          run.meta.branch = branch;
          run.meta.baseBranch = clone.base;
          run.meta.hostPath = toHostPath(clone.dir);
          run.meta.vscodeUrl = vscodeUrlFor(clone.dir);
          cand.branch = branch;
          cand.hostPath = run.meta.hostPath;
          cand.vscodeUrl = run.meta.vscodeUrl;
          for (const [name, command] of [
            ['setup', task.setupCommand],
            ['framework', workflow?.setup(cand.spec.engine)],
          ] as const) {
            if (command) {
              run.throwIfStopped();
              recorder.phase(name, { command });
              const r = await shell(command, clone.dir);
              if (!r.passed) {
                throw new Error(`The ${name} command failed (${command}): ${r.outputTail.slice(-600)}`);
              }
            }
          }
          if (workflow) {
            await commitAll(clone.dir, 'Set up the project');
            cand.diffBase = await git(['rev-parse', 'HEAD'], clone.dir);
          }
          cand.metrics.prepareMs = Math.round(performance.now() - started);
        }
        run.throwIfStopped();
        // Only now: cloning and installing say nothing about a model.
        recorder.begin();
        timer = setTimeout(() => {
          timedOut = true;
          run.push('system', `Timed out after ${cmp.timeoutMinutes} minutes.`);
          void run.stop();
        }, cmp.timeoutMinutes * 60_000);
        cand.status = 'running';
        recorder.log.write('status', { status: 'running' });
        this.touchCandidate(cand);
        const session = await runs.openSession(run, { tap: recorder.tap(), env: CLEAN_ENV, askPermission: true });
        const step = async (name: string, text: string): Promise<void> => {
          recorder.turn();
          await recorder.step(name, () => run.turn(session, text));
        };
        const first = candidatePrompt(task, { branch, baseBranch });
        const phases = workflow?.phases(cand.spec.engine) ?? [];
        if (!phases.length) {
          await step('work', first);
        }
        for (const [i, p] of phases.entries()) {
          const intro = 'You do this task step by step with a framework. Do only the step in each message; call `report_status` after the last one only.';
          const last = i === phases.length - 1 ? '\n\nThis is the last step. Check your work, commit, and call `report_status`.' : '';
          await step(p.name, `${i === 0 ? `${first}\n\n${intro}\n\n` : ''}${p.prompt}${last}`);
        }
        const complete = (): boolean => run.reported || (task.kind === 'investigate' && !!finalAnswer(run.transcript));
        for (let i = 0; i < MAX_REMINDERS && !complete(); i++) {
          await step('reminder', CONTINUE_PROMPT);
        }
        finishedWork = complete();
      },
      async () => {
        clearTimeout(timer);
        clearInterval(asker);
        await this.finishCandidate(ctl, cand, run, recorder, checkoutDir, timedOut, finishedWork);
      },
    );
  }

  /** After the agent ended: what it changed or answered, whether it verifies, what it cost; then saves everything. */
  private async finishCandidate(
    ctl: Active,
    cand: CandidateRecord,
    run: Run,
    recorder: CandidateRecorder,
    dir: string | undefined,
    timedOut: boolean,
    finishedWork: boolean,
  ): Promise<void> {
    // Before the checks: their time is not the candidate's.
    recorder.refresh();
    const workMs = cand.metrics.durationMs;
    const cmp = store.getComparison(ctl.id)!;
    const { task } = cmp;
    // A stopped engine must not change files while they are measured.
    const userStopped = run.status === 'stopped' && !timedOut && !cand.error;
    cand.timedOut = timedOut || undefined;
    cand.summary = run.meta.summary;
    cand.error = cand.error ?? (timedOut ? `Timed out after ${cmp.timeoutMinutes} minutes.` : run.meta.error);
    const settled = (): CandidateRecord['status'] =>
      run.status === 'done' ? (finishedWork ? 'done' : 'incomplete') : userStopped || (run.status === 'stopped' && this.shuttingDown) ? 'stopped' : 'failed';
    try {
      if (dir && !this.shuttingDown) {
        cand.status = 'verifying';
        this.touchCandidate(cand);
        await this.collectChanges(cmp, cand, dir);
        if ((task.verifyCommand || task.acceptance) && !userStopped) {
          recorder.phase('verify', { command: task.verifyCommand, acceptance: task.acceptance?.command });
          const ref = await git(['rev-parse', 'HEAD'], dir);
          const r = await exclusiveCheck(() => verifyResult(dir, ref, cand.diffBase!, task));
          cand.metrics.verify = r.verify;
          cand.metrics.acceptance = r.acceptance;
          cand.metrics.testsDetect = r.testsDetect;
          writeCandidateFile(cmp.id, cand.id, 'verify.log', r.log);
        }
      }
      if (task.kind === 'investigate' || (!dir && task.kind !== 'implement')) {
        const answer = finalAnswer(run.transcript);
        if (answer) {
          writeCandidateFile(cmp.id, cand.id, 'answer.md', answer);
          cand.answerPreview = answer.slice(0, 600);
          cand.metrics.answer = answerMetrics(answer, cand.metrics.toolCalls.total);
        }
      }
      await recorder.applyEngineRecords();
    } catch (e) {
      recorder.log.write('error', { message: errorMessage(e), where: 'collect' });
      cand.error ??= `Could not collect the results: ${errorMessage(e)}`;
    }
    cand.status = settled();
    cand.endedAt = Date.now();
    recorder.finish();
    cand.metrics.durationMs = workMs;
    if (cand.status === 'incomplete') {
      cand.error ??= 'It ended before it reported to be finished, and reminders did not help.';
    }
    recorder.log.write('status', { status: cand.status, error: cand.error });
    this.touchCandidate(cand);
  }

  /** Commits what the agent left uncommitted (in its own throwaway branch) and measures the change against the pinned base. */
  private async collectChanges(cmp: ComparisonRecord, cand: CandidateRecord, dir: string): Promise<void> {
    const base = cand.diffBase!;
    const artifacts = workflowOf(cand.spec.workflow, cmp.task)?.artifacts ?? [];
    await commitAll(dir, 'Uncommitted work of the candidate');
    const only = productOnly(artifacts);
    const diff = (...args: string[]): Promise<string> => git(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', ...args], dir);
    const numstat = parseNumstat(await diff('--numstat', base, 'HEAD', ...only));
    const added = (await diff('--name-only', '--diff-filter=A', base, 'HEAD', ...only)).split('\n').filter(Boolean);
    const fullPatch = await diff(base, 'HEAD', ...only);
    const truncated = fullPatch.length > MAX_PATCH;
    const patch = truncated ? `${fullPatch.slice(0, MAX_PATCH)}\n... (cut: the patch is larger than ${MAX_PATCH / 1024 / 1024} MB)` : fullPatch;
    writeCandidateFile(cmp.id, cand.id, 'changes.patch', patch);
    const lines = addedLines(fullPatch);
    cand.metrics.diff = summarizeDiff(numstat, new Set(added), fullPatch.length, truncated, addedLinesInTests(fullPatch));
    // Tests are meant to be many and repetitive; only what ships counts as complexity.
    const shipped = cand.metrics.diff.fileList.filter((f) => !f.isTest).map((f) => f.path);
    cand.metrics.complexity = shipped.length ? complexityOf(addedLines(await diff(base, 'HEAD', '--', ...shipped.map((f) => `:(literal)${f}`)))) : undefined;
    cand.metrics.integrity = integrityOf(cand.metrics.diff.fileList, lines);
    if (artifacts.length) {
      const all = parseNumstat(await diff('--numstat', base, 'HEAD')).reduce((s, f) => s + f.additions, 0);
      cand.metrics.frameworkLines = all - cand.metrics.diff.additions;
    }
  }

  // ---------- judging and closing ----------

  private async conclude(ctl: Active): Promise<void> {
    const cmp = store.getComparison(ctl.id);
    if (!cmp) {
      return;
    }
    const candidates = store.candidates(ctl.id);
    const usable = candidates.filter(judgeable);
    if (cmp.judge && !ctl.stopped && usable.length >= 2) {
      cmp.status = 'judging';
      store.saveComparison(cmp);
      this.publish(cmp.id);
      await this.judge(ctl, cmp, usable);
    }
    const fresh = store.getComparison(ctl.id)!;
    fresh.status = ctl.stopped ? 'stopped' : store.candidates(ctl.id).some((c) => c.status === 'done') ? 'done' : 'failed';
    for (const c of store.candidates(ctl.id)) {
      // Installed packages are hundreds of megabytes per clone and can be installed again; what git tracks stays.
      if (c.checkoutDir) {
        await git(['clean', '-ffdXq'], c.checkoutDir).catch(() => undefined);
      }
    }
    fresh.endedAt = Date.now();
    fresh.confidence = confidenceOf(
      fresh,
      store.candidates(ctl.id).filter((c) => c.status !== 'skipped'),
    );
    store.saveComparison(fresh);
    this.publish(fresh.id);
  }

  /**
   * Scores the results with several independent passes of the judge: a new session and new letters each time, so neither the order
   * nor one unlucky answer decides. The median counts, and facts (checks run by the app) limit it.
   */
  async judge(ctl: Active | undefined, cmp: ComparisonRecord, candidates: CandidateRecord[]): Promise<void> {
    const spec = cmp.judge;
    if (!spec) {
      return;
    }
    const results = new Map<string, PassResult[]>(candidates.map((c) => [c.id, []]));
    const pseudo: CandidateRecord = {
      id: 'judge',
      comparisonId: cmp.id,
      position: 99,
      spec,
      label: 'Judge',
      status: 'running',
      engineLabel: engineInfo(spec.engine).label,
      metrics: emptyMetrics(),
      updatedAt: Date.now(),
    };
    const recorder = new CandidateRecorder(pseudo, () => undefined);
    recorder.begin();
    cmp.judgeError = undefined;
    const wanted = spec.passes ?? 3;
    for (let pass = 0; pass < wanted && !ctl?.stopped; pass++) {
      await this.judgePass(ctl, cmp, candidates, recorder, results);
    }
    await recorder.applyEngineRecords().catch(() => undefined);
    recorder.refresh();
    cmp.judgeCost = pseudo.metrics.cost;
    for (const c of candidates) {
      const passes = results.get(c.id)!;
      if (passes.length) {
        // Re-read: you may have rated the candidate while the judge worked.
        const fresh = store.getCandidate(c.id) ?? c;
        fresh.judgement = combine(passes, fresh, cmp.task.kind);
        this.touchCandidate(fresh);
      }
    }
    const got = results.get(candidates[0].id)!.length;
    if (got < wanted && !ctl?.stopped) {
      cmp.judgeError = got ? `Only ${got} of ${wanted} passes gave a usable answer.` : (cmp.judgeError ?? 'The judge did not answer in the expected format.');
    }
    const winnerId = store.getComparison(cmp.id)?.winnerId;
    store.saveComparison({ ...cmp, winnerId });
  }

  private async judgePass(
    ctl: Active | undefined,
    cmp: ComparisonRecord,
    candidates: CandidateRecord[],
    recorder: CandidateRecorder,
    results: Map<string, PassResult[]>,
  ): Promise<void> {
    const spec = cmp.judge!;
    const labels = blindLabels(candidates.length);
    const inputs = candidates
      .map((candidate, i) => ({
        label: labels[i],
        candidate,
        patch: readCandidateFile(cmp.id, candidate.id, 'changes.patch'),
        answer: readCandidateFile(cmp.id, candidate.id, 'answer.md'),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const material = new Map(inputs.map((i) => [i.label, `${i.patch ?? ''}\n${i.answer ?? ''}`]));
    const run = runs.create('compare', `Judge: ${cmp.title}`.slice(0, 200), {
      engine: spec.engine,
      model: spec.model,
      effort: spec.effort,
      servers: [],
      writePolicy: 'deny',
      auto: true,
      comparison: { id: cmp.id, role: 'judge' },
    });
    if (ctl) {
      ctl.judgeRun = run;
    }
    cmp.judgeRunId = run.id;
    await runs.execute(
      run,
      async () => {
        run.setStatus('running');
        const files = engineInfo(spec.engine).kind === 'acp' && (await this.judgeFolder(cmp, inputs, run.meta.cwd));
        const session = await runs.openSession(run, { readOnly: true, tap: recorder.tap(), env: CLEAN_ENV, askPermission: true });
        await run.turn(session, judgePrompt(cmp.task, inputs, files));
        let parsed = parsePass(finalAnswer(run.transcript), cmp.task.kind, material);
        if (!parsed && !run.stopped) {
          await run.turn(session, 'Your reply could not be read. Reply again with ONLY the ```json block described above, with every letter in it.');
          parsed = parsePass(finalAnswer(run.transcript), cmp.task.kind, material);
        }
        if (parsed) {
          inputs.forEach((i) => results.get(i.candidate.id)!.push(parsed.get(i.label)!));
        }
      },
      async () => {
        if (run.status === 'failed') {
          cmp.judgeError = run.meta.error ?? 'The judge run failed.';
        }
        rmSync(run.meta.cwd, { recursive: true, force: true });
      },
    );
  }

  /** The original code and each result as plain folders the judge can read; false when a checkout is gone. */
  private async judgeFolder(cmp: ComparisonRecord, inputs: { label: string; candidate: CandidateRecord }[], cwd: string): Promise<boolean> {
    try {
      const first = inputs[0].candidate;
      if (!cmp.baseCommit || !first.checkoutDir) {
        return false;
      }
      mkdirSync(cwd, { recursive: true });
      await exportTree(first.checkoutDir, cmp.baseCommit, path.join(cwd, 'base'), []);
      for (const { label, candidate } of inputs) {
        await exportTree(candidate.checkoutDir!, 'HEAD', path.join(cwd, label), workflowOf(candidate.spec.workflow, cmp.task)?.artifacts ?? []);
      }
      return true;
    } catch (e) {
      console.warn(`[compare ${cmp.id}] no folders for the judge: ${errorMessage(e)}`);
      return false;
    }
  }

  /** Scores again with the judge (after changing it, or when it failed). */
  async rejudge(id: string, judge?: JudgeSpec): Promise<void> {
    const cmp = store.getComparison(id);
    if (!cmp) {
      throw new HttpError(404, 'Comparison not found');
    }
    if (this.active.has(id)) {
      throw new HttpError(409, 'The comparison is still running.');
    }
    const next = judge ?? cmp.judge;
    if (!next) {
      throw new HttpError(400, 'Pick an engine for the judge.');
    }
    const usable = store.candidates(id).filter(judgeable);
    if (usable.length < 2) {
      throw new HttpError(400, 'At least two candidates need a result to be judged.');
    }
    cmp.judge = next;
    cmp.status = 'judging';
    store.saveComparison(cmp);
    this.publish(id);
    void this.judge(undefined, cmp, usable).finally(() => {
      const fresh = store.getComparison(id)!;
      fresh.status = 'done';
      fresh.confidence = confidenceOf(
        fresh,
        store.candidates(id).filter((c) => c.status !== 'skipped'),
      );
      store.saveComparison(fresh);
      this.publish(id);
    });
  }

  // ---------- control ----------

  async stop(id: string): Promise<void> {
    const ctl = this.active.get(id);
    if (!ctl) {
      return;
    }
    ctl.stopped = true;
    this.skipQueued(ctl, 'Stopped before it started.');
    await Promise.allSettled([...ctl.runs.values(), ...(ctl.judgeRun ? [ctl.judgeRun] : [])].map((r) => r.stop()));
    void this.pump(ctl);
  }

  async stopCandidate(id: string, candidateId: string): Promise<void> {
    const ctl = this.active.get(id);
    const cand = store.getCandidate(candidateId);
    if (!cand || cand.comparisonId !== id) {
      throw new HttpError(404, 'Candidate not found');
    }
    if (ctl?.queue.includes(candidateId)) {
      ctl.queue.splice(ctl.queue.indexOf(candidateId), 1);
      cand.status = 'skipped';
      cand.error = 'Skipped by you.';
      this.touchCandidate(cand);
      void this.pump(ctl);
      return;
    }
    await ctl?.runs.get(candidateId)?.stop();
  }

  async remove(id: string): Promise<void> {
    await this.stop(id);
    for (const c of store.candidates(id)) {
      if (c.checkoutDir) {
        rmSync(path.dirname(c.checkoutDir), { recursive: true, force: true });
      }
      if (c.runId) {
        await runs.delete(c.runId).catch(() => undefined);
      }
    }
    store.remove(id);
    this.publish(id);
  }

  rate(id: string, candidateId: string, rating: { stars: number; note?: string } | null): CandidateRecord {
    const cand = store.getCandidate(candidateId);
    if (!cand || cand.comparisonId !== id) {
      throw new HttpError(404, 'Candidate not found');
    }
    if (ACTIVE_CANDIDATE.includes(cand.status)) {
      throw new HttpError(409, 'Rate a candidate once it has finished.');
    }
    cand.rating = rating ? { stars: Math.max(1, Math.min(5, Math.round(rating.stars))), note: rating.note?.slice(0, 1000) } : undefined;
    this.touchCandidate(cand);
    return cand;
  }

  setWinner(id: string, candidateId: string | null): void {
    const cmp = store.getComparison(id);
    if (!cmp) {
      throw new HttpError(404, 'Comparison not found');
    }
    if (candidateId && !store.candidates(id).some((c) => c.id === candidateId)) {
      throw new HttpError(400, 'Unknown candidate');
    }
    cmp.winnerId = candidateId ?? undefined;
    store.saveComparison(cmp);
    this.publish(id);
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  activeCount(): number {
    return [...this.active.values()].reduce((n, c) => n + c.running.size, 0);
  }
}

export const compare = new CompareService();

/** Whether a candidate is still working or waiting. */
export const candidateActive = (c: CandidateRecord): boolean => ACTIVE_CANDIDATE.includes(c.status);
