import { all } from '../../db.js';
import { runs } from '../../runs/manager.js';
import { errorMessage } from '../../util.js';
import { type PrState, parsePrUrl, prState } from '../github.js';
import {
  type Flow,
  type FlowStep,
  TERMINAL_STEPS,
  expandTemplate,
  isProcessTask,
  processStepOf,
  stepKey,
  templateOf,
} from '../types.js';
import { FlowService } from "../service.js";
import { CODING_KINDS, PROCESS_KINDS, RECHECK_MS, Row, toFlow } from "../service.js";

export async function tick(self: FlowService): Promise<void> {
    if (self.stopped) {
      return;
    }
    if (self.ticking) {
      self.again = true;
      return;
    }
    self.ticking = true;
    try {
      do {
        self.again = false;
        for (const f of all<Row>("SELECT * FROM flows WHERE status = 'attention'").map(toFlow)) {
          await self.recheck(f);
        }
        for (const f of all<Row>("SELECT * FROM flows WHERE status = 'running'").map(toFlow)) {
          await self.advance(f);
        }
      } while (self.again && !self.stopped);
    } finally {
      self.ticking = false;
    }
  }

/** A pull request step that needs you continues by itself once its PR was merged outside the flow, or its stuck checks are green again. */
export async function recheck(self: FlowService, f: Flow): Promise<void> {
    const s = f.steps.find((x) => !TERMINAL_STEPS.includes(x.status));
    if (!s || s.status !== 'attention' || (s.kind !== 'pr-review' && s.kind !== 'merge') || Date.now() - (self.rechecked.get(f.id) ?? 0) < RECHECK_MS) {
      return;
    }
    self.rechecked.set(f.id, Date.now());
    const url = self.prOf(f, s);
    const ref = url ? parsePrUrl(url) : undefined;
    if (!ref) {
      return;
    }
    let pr: PrState;
    try {
      pr = await prState(ref);
    } catch {
      return;
    }
    const green = s.state?.stuck === true && pr.state === 'OPEN' && pr.checks === 'SUCCESS' && pr.mergeable !== 'CONFLICTING';
    if (pr.state !== 'MERGED' && !green) {
      return;
    }
    // Re-read: the user may have acted on the flow meanwhile.
    const latest = self.get(f.id);
    const step = latest?.status === 'attention' ? latest.steps.find((x) => x.id === s.id && x.status === 'attention') : undefined;
    if (!latest || !step) {
      return;
    }
    Object.assign(step, { status: 'running', error: undefined, state: { ...step.state, stuck: undefined } });
    latest.status = 'running';
    self.log(latest, pr.state === 'MERGED' ? `${url} was merged outside the flow: continuing.` : `The checks of ${url} are green again: continuing.`);
    self.save(latest);
    self.again = true;
  }

/** Flows made before process tasks were recognized: their coding steps are stopped and replaced by the test or deploy step. */
export async function fixProcessTasks(self: FlowService, f: Flow): Promise<boolean> {
    const process = new Set(f.tasks.filter((t) => isProcessTask(t.title)).map((t) => t.id));
    const wrong = f.steps.filter((s) => s.taskId !== undefined && process.has(s.taskId) && CODING_KINDS.includes(s.kind));
    if (!wrong.length) {
      return false;
    }
    for (const s of wrong) {
      await self.stopRuns(s);
    }
    const existing = new Map(f.steps.filter((s) => !wrong.includes(s)).map((s) => [stepKey(s), s]));
    const next = expandTemplate(templateOf(f), f.tasks, f.story.id, f.prMode ?? 'per-task').map((d) => existing.get(stepKey(d)) ?? d);
    f.steps = [...f.steps.filter((s) => !next.includes(s) && !wrong.includes(s) && TERMINAL_STEPS.includes(s.status)), ...next];
    const titles = f.tasks.filter((t) => process.has(t.id)).map((t) => `#${t.id} ${t.title}`);
    self.log(f, `${titles.join(', ')}: not coded; the flow's test and deploy steps cover ${titles.length > 1 ? 'them' : 'it'}.`, 'warn');

    return true;
  }

/** A test or deploy step starting: its process task (Technical test, Deploy to stg...) is picked up, and closed when the step is done. */
export async function bindProcessTask(self: FlowService, f: Flow, s: FlowStep): Promise<void> {
    if (!PROCESS_KINDS.includes(s.kind) || s.state?.workItemId !== undefined) {
      return;
    }
    const own = f.tasks.find((t) => t.id === s.taskId && isProcessTask(t.title));
    if (own) {
      s.state = { ...s.state, workItemId: own.id, workItemTitle: own.title };
      await self.pickUp(f, own.id);

      return;
    }
    if (s.taskId !== f.story.id) {
      return;
    }
    try {
      const children = await runs.workItemChildren(self.area(f), f.story.id);
      const task = children.find((w) => w.type.toLowerCase() === 'task' && processStepOf(w.title) === s.kind);
      if (!task) {
        return;
      }
      s.state = { ...s.state, workItemId: task.id, workItemTitle: task.title };
      self.log(f, `"${s.title}" covers #${task.id} ${task.title}.`);
      await self.pickUp(f, task.id);
    } catch (e) {
      self.log(f, `Could not find the process task of "${s.title}": ${errorMessage(e)}`, 'warn');
    }
  }

export async function migrateProcessTasks(self: FlowService): Promise<void> {
    for (const f of all<Row>("SELECT * FROM flows WHERE status IN ('running', 'attention', 'paused')").map(toFlow)) {
      try {
        if (!(await self.fixProcessTasks(f))) {
          continue;
        }
        // The flow waited on a coding step of a process task: it can go on.
        if (f.status === 'attention' && !f.steps.some((s) => s.status === 'attention' || s.status === 'failed')) {
          f.status = 'running';
        }
        self.save(f);
      } catch (e) {
        console.warn(`Could not fix the process tasks of flow ${f.id}: ${errorMessage(e)}`);
      }
    }
  }
