import type { WorkItem } from './types.js';
import { isOpenState, refOf } from './common.js';
import { escapeHtml } from '../util.js';

/** Tasks the process template creates on every story; they never count as implementation work. */
const PROCESS_TASK = /^(tasking|non-functional requirements|(fa\/)?technical test|fa test|deploy\b.*|done)$/i;

export function isProcessTask(title: string): boolean {
  return PROCESS_TASK.test(title.trim());
}

/** Open process tasks that have remaining hours but no original estimate; the estimate becomes the remaining hours. */
export function processEstimatesToFill(items: WorkItem[]): { id: number; hours: number }[] {
  return items
    .filter((w) => w.type.toLowerCase() === 'task' && isProcessTask(w.title) && isOpenState(w.state) && !w.originalEstimate && (w.remainingWork ?? 0) > 0)
    .map((w) => ({ id: w.id, hours: w.remainingWork as number }));
}

/**
 * Comment tokens Orrery leaves on a user story so it is never tasked twice.
 * TASKED: the story was split; delete the comment to task it again. PLACEHOLDER: only a placeholder task exists until the story gets a description.
 */
export const TASKED_MARKER = 'ORRERY:TASKED';
export const PLACEHOLDER_MARKER = 'ORRERY:PLACEHOLDER';

export type TaskingMarker = 'tasked' | 'placeholder';

/** How a sprint item gets its tasks: the full tasking, a placeholder until the story has a description, or one Implementation task (bugs, spikes...). */
export type EstimateMode = 'tasking' | 'placeholder' | 'implementation';

/** Below this many characters of text in the description and acceptance criteria, a story is too thin to split. */
export const THIN_STORY_CHARS = 100;

export function taskingMarker(comments: string[]): TaskingMarker | undefined {
  if (comments.some((c) => c.includes(TASKED_MARKER))) {
    return 'tasked';
  }
  return comments.some((c) => c.includes(PLACEHOLDER_MARKER)) ? 'placeholder' : undefined;
}

export function isUserStory(w: WorkItem): boolean {
  return w.type.toLowerCase() === 'user story';
}

function htmlText(html?: string): string {
  return (html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isThinStory(w: WorkItem): boolean {
  return `${htmlText(w.description)} ${htmlText(w.acceptanceCriteria)}`.trim().length < THIN_STORY_CHARS;
}

/** Child tasks that are real work: not process tasks, not removed. */
export function devTasks(children: WorkItem[]): WorkItem[] {
  return children.filter((c) => c.type.toLowerCase() === 'task' && c.state.toLowerCase() !== 'removed' && !isProcessTask(c.title));
}

/** The placeholder task to reuse when a placeholder story is finally tasked. */
export function placeholderTask(children: WorkItem[]): WorkItem | undefined {
  return devTasks(children).find((c) => /^implementation$/i.test(c.title.trim()) && c.state.toLowerCase() === 'new');
}

/** What an unattended run does for one open item; `skip` explains why nothing is done. */
export function estimateMode(w: WorkItem, children: WorkItem[], marker: TaskingMarker | undefined): { mode: EstimateMode } | { skip: string } {
  const hasDevTask = devTasks(children).length > 0;
  if (!isUserStory(w)) {
    return hasDevTask ? { skip: 'already has an implementation task' } : { mode: 'implementation' };
  }
  if (marker === 'tasked') {
    return { skip: 'already tasked by Orrery' };
  }
  if (isThinStory(w)) {
    if (marker === 'placeholder') {
      return { skip: 'placeholder created, waiting for a description' };
    }
    return hasDevTask ? { skip: 'already has an implementation task' } : { mode: 'placeholder' };
  }
  if (marker === 'placeholder') {
    return { mode: 'tasking' };
  }
  return hasDevTask ? { skip: 'already has tasks not created by Orrery' } : { mode: 'tasking' };
}

/** Open sprint items (stories, bugs, spikes...) that need tasks, with the reason for every item left out. */
export function selectForEstimate(
  items: WorkItem[],
  types: string[],
  markers: Map<number, TaskingMarker> = new Map(),
): { pick: { item: WorkItem; mode: EstimateMode }[]; skipped: { id: number; reason: string }[] } {
  const children = new Map<number, WorkItem[]>();
  for (const w of items) {
    if (w.parentId) {
      children.set(w.parentId, [...(children.get(w.parentId) ?? []), w]);
    }
  }
  const pick: { item: WorkItem; mode: EstimateMode }[] = [];
  const skipped: { id: number; reason: string }[] = [];
  for (const w of estimateCandidates(items, types)) {
    if (!isOpenState(w.state)) {
      skipped.push({ id: w.id, reason: 'already done' });
      continue;
    }
    const decision = estimateMode(w, children.get(w.id) ?? [], markers.get(w.id));
    if ('skip' in decision) {
      skipped.push({ id: w.id, reason: decision.skip });
    } else {
      pick.push({ item: w, mode: decision.mode });
    }
  }
  return { pick, skipped };
}

/** Sprint items (not tasks, not context parents) of the area's work item types. */
export function estimateCandidates(items: WorkItem[], types: string[]): WorkItem[] {
  const allowed = new Set(types.map((t) => t.toLowerCase()));
  return items.filter((w) => {
    const type = w.type.toLowerCase();
    return !w.context && type !== 'task' && (allowed.size === 0 || allowed.has(type));
  });
}

/** The marker comment the app posts once a user story got its tasks. */
export function markerComment(marker: TaskingMarker, tasks: WorkItem[], date: string): string {
  const hours = tasks.reduce((sum, t) => sum + (t.originalEstimate ?? t.remainingWork ?? 0), 0);
  const list = tasks.map((t) => `${refOf(t)} ${t.title}${t.originalEstimate !== undefined ? ` (${t.originalEstimate} h)` : ''}`).join(', ');
  const text =
    marker === 'tasked'
      ? `Tasked by Orrery on ${date}: ${tasks.length} task${tasks.length === 1 ? '' : 's'}, ${hours} h (${list}). Subtask and Estimate sprint skip this story while this comment exists: delete it to task the story again.`
      : `Placeholder task created by Orrery on ${date} because the story has no description yet: ${list}. Once the story has a description, Subtask or Estimate sprint tasks it properly and reuses this task.`;
  return `<p>${escapeHtml(text)}</p><p><code>[${marker === 'tasked' ? TASKED_MARKER : PLACEHOLDER_MARKER}]</code></p>`;
}
