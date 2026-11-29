import {
  type EstimateMode,
  type TaskingMarker,
  PLACEHOLDER_MARKER,
  TASKED_MARKER,
  devTasks,
  estimateCandidates,
  estimateMode,
  isUserStory,
  markerComment,
  placeholderTask,
  processEstimatesToFill,
  selectForEstimate,
  taskingMarker,
} from '../../trackers/estimate.js';
import { isOpenState } from '../../trackers/common.js';
import type { WorkItem } from '../../trackers/types.js';
import { codingAgent } from '../../engine/registry.js';
import { type TrackerArea } from '../../settings.js';
import { errorMessage } from '../../util.js';
import {
  estimatorPrompt,
  subtaskerPrompt,
  taskerPrompt,
  type TaskingMode,
} from '../prompts.js';
import { Run } from '../run.js';
import { workItemMeta } from '../tree.js';
import { RunManager } from "../manager.js";
import { MAX_INSTRUCTIONS, SPRINT_ESTIMATE_PARALLEL } from "../manager.js";

export async function startSubtask(self: RunManager, area: TrackerArea, workItemId: number, auto = false, instructions?: string): Promise<Run> {
    const existing = self.activeFor(workItemId, 'subtask');
    if (existing) {
      return existing;
    }
    const wi = await self.tracker(area).item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const children = await self.storyChildren(area, wi.id);
    let mode: EstimateMode = 'implementation';
    let marker: TaskingMarker | undefined;
    if (isUserStory(wi)) {
      marker = taskingMarker(await self.storyComments(area, wi.id));
      if (auto) {
        const decision = estimateMode(wi, children, marker);
        if ('skip' in decision) {
          throw new Error(`#${wi.id}: ${decision.skip}.`);
        }
        mode = decision.mode;
      } else if (marker === 'tasked') {
        throw new Error(`#${wi.id} was already tasked by Orrery. To task it again, delete its "${TASKED_MARKER}" comment in Azure DevOps.`);
      } else {
        mode = 'tasking';
      }
    }
    const run = self.createSubtaskRun(area, wi, auto, mode, children, marker === 'placeholder' ? placeholderTask(children)?.id : undefined);
    run.meta.instructions = auto ? undefined : instructions?.trim().slice(0, MAX_INSTRUCTIONS) || undefined;
    // The tasking agent sets the process task efforts itself (by complexity); prefilling them would stop it.
    const prefill = mode === 'tasking' ? Promise.resolve(0) : self.fillProcessEstimates(area, async () => children);
    void prefill.finally(() => run.status === 'queued' && self.executeSubtask(run, area, wi));
    return run;
  }

export async function storyChildren(self: RunManager, area: TrackerArea, id: number): Promise<WorkItem[]> {
    const children = await self.tracker(area).children(id);
    return children.filter((c) => c.state.toLowerCase() !== 'removed');
  }

export function storyComments(self: RunManager, area: TrackerArea, id: number): Promise<string[]> {
    return self.tracker(area).comments(id);
  }

/** Marker comments of the given stories, a few at a time, and the stories whose comments could not be read. */
export async function markersFor(self: RunManager, area: TrackerArea, stories: WorkItem[]): Promise<{ markers: Map<number, TaskingMarker>; unreadable: Set<number> }> {
    const markers = new Map<number, TaskingMarker>();
    const unreadable = new Set<number>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < stories.length) {
        const story = stories[next++];
        try {
          const marker = taskingMarker(await self.storyComments(area, story.id));
          if (marker) {
            markers.set(story.id, marker);
          }
        } catch (e) {
          console.warn(`Could not read the comments of #${story.id}: ${errorMessage(e)}`);
          unreadable.add(story.id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, stories.length) }, worker));
    return { markers, unreadable };
  }

/** Once the tasking agent created (or reshaped) tasks: posts the marker comment, then removes the Tasking task after a real tasking. */
export async function finishTasking(self: RunManager, run: Run, area: TrackerArea, id: number): Promise<void> {
    const t = run.meta.tasking;
    if (!t || t.marked) {
      return;
    }
    const children = await self.storyChildren(area, id);
    const changed = devTasks(children).filter((c) => !t.before.some((b) => b.id === c.id && b.title === c.title));
    if (changed.length === 0) {
      run.push('system', 'No task was created or changed, so no Orrery marker comment was added.');
      return;
    }
    const marker: TaskingMarker = t.mode === 'placeholder' ? 'placeholder' : 'tasked';
    const html = markerComment(marker, changed, new Date().toISOString().slice(0, 10));
    await self.tracker(area).addComment(id, html);
    t.marked = true;
    run.push('system', `Added the ${marker === 'tasked' ? TASKED_MARKER : PLACEHOLDER_MARKER} comment to #${id}.`);
    if (marker === 'tasked') {
      for (const tasking of children.filter((c) => c.type.toLowerCase() === 'task' && /^tasking$/i.test(c.title.trim()) && isOpenState(c.state))) {
        await self.updateWorkItem(area, tasking.id, { state: 'Removed' });
        run.push('system', `Set Tasking task #${tasking.id} to Removed.`);
      }
    }
    self.save(run);
  }

/** Process tasks (Deploy, tests, Done...) keep only Remaining hours from the template; copy them into Original Estimate. Never blocks tasking. */
export async function fillProcessEstimates(self: RunManager, area: TrackerArea, load: () => Promise<WorkItem[]>): Promise<number> {
    let filled = 0;
    try {
      for (const { id, hours } of processEstimatesToFill(await load())) {
        await self.updateWorkItem(area, id, { originalEstimate: String(hours) });
        filled++;
      }
    } catch (e) {
      console.warn(`Could not fill the original estimates: ${errorMessage(e)}`);
    }
    return filled;
  }

export function createSubtaskRun(self: RunManager, area: TrackerArea, wi: WorkItem, auto: boolean, mode: EstimateMode = 'implementation', children: WorkItem[] = [], placeholderId?: number): Run {
    return self.create('subtask', `${auto ? 'Estimating' : 'Subtasking'} #${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      servers: self.defaultServers(),
      aliases: self.aliases(),
      ...workItemMeta(wi),
      areaName: area.name,
      auto: auto || undefined,
      tasking: mode === 'implementation' ? undefined : { mode, before: devTasks(children).map((c) => ({ id: c.id, title: c.title })), placeholderId },
    });
  }

export function executeSubtask(self: RunManager, run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    const auto = !!run.meta.auto;
    const tasking = run.meta.tasking;
    return self.execute(run, async () => {
      run.setStatus('subtasking');
      const ctx = self.promptContext(area, wi);
      if (!tasking) {
        const session = await self.openSession(run, { agent: 'subtasker', readOnly: true });
        await run.turn(session, auto ? estimatorPrompt(ctx) : subtaskerPrompt(ctx, false, run.meta.instructions), !auto);
        return;
      }
      const mode: TaskingMode = tasking.mode === 'placeholder' ? 'placeholder' : auto ? 'unattended' : 'interactive';
      const placeholder = tasking.before.find((b) => b.id === tasking.placeholderId);
      const session = await self.openSession(run, { agent: 'tasker', readOnly: true });
      await run.turn(session, taskerPrompt(ctx, mode, placeholder, run.meta.instructions), !auto);
      await self.finishTasking(run, area, wi.id);
    });
  }

/** Queues one unattended tasking run per sprint item that needs tasks (full tasking, placeholder or Implementation task); a few run at a time. */
export async function startSprintEstimate(self: RunManager, area: TrackerArea, iterationId?: string): Promise<{ started: number; filled: number; skipped: { id: number; reason: string }[] }> {
    const snapshot = await self.loadWorkItems(area, 'sprint', iterationId);
    const stories = estimateCandidates(snapshot.items, area.workItemTypes).filter((w) => isUserStory(w) && isOpenState(w.state));
    const { markers, unreadable } = await self.markersFor(area, stories);
    const selection = selectForEstimate(snapshot.items, area.workItemTypes, markers);
    // Without its comments a story might already be tasked: skip it rather than risk duplicate tasks.
    const pick = selection.pick.filter((p) => !unreadable.has(p.item.id));
    const skipped = [...selection.skipped, ...[...unreadable].map((id) => ({ id, reason: 'comments could not be read' }))];
    const tasked = new Set(pick.filter((p) => p.mode === 'tasking').map((p) => p.item.id));
    const filled = await self.fillProcessEstimates(area, async () => snapshot.items.filter((w) => !w.parentId || !tasked.has(w.parentId)));
    const children = (id: number): WorkItem[] => snapshot.items.filter((w) => w.parentId === id);
    const queue = pick
      .filter((p) => !self.activeFor(p.item.id, 'subtask'))
      .map(({ item, mode }) => ({
        wi: item,
        run: self.createSubtaskRun(area, item, true, mode, children(item.id), markers.get(item.id) === 'placeholder' ? placeholderTask(children(item.id))?.id : undefined),
      }));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const { wi, run } = queue[next++];
        if (run.status === 'queued') {
          await self.executeSubtask(run, area, wi);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(SPRINT_ESTIMATE_PARALLEL, queue.length) }, worker));
    return { started: queue.length, filled, skipped };
  }
