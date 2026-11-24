import type { FieldUpdate, WorkItem } from './types.js';

export interface Identity {
  name?: string;
  email?: string;
}

/** Parses an assignee, which providers return as an identity object or as "Name <email>". */
export function parseAssignee(raw: unknown): WorkItem['assignedTo'] {
  if (!raw) {
    return undefined;
  }
  if (typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    const name = typeof r.displayName === 'string' ? r.displayName : undefined;
    const email = typeof r.uniqueName === 'string' ? r.uniqueName : undefined;
    return name || email ? { name: name ?? email!, email } : undefined;
  }
  const text = String(raw).trim();
  const m = /^(.*?)\s*<(.+)>$/.exec(text);
  if (m) {
    return { name: m[1] || m[2], email: m[2] };
  }
  return text ? { name: text, email: text.includes('@') ? text : undefined } : undefined;
}

/** Fields that pick a task up: the Active (in-progress) state unless it is already in progress or finished, and the assignee. */
export function pickUpFields(
  wi: { state: string; assignedTo?: { email?: string } },
  states: { name: string; category?: string }[],
  me?: { email: string },
): FieldUpdate {
  const fields: FieldUpdate = {};
  const category = (states.find((x) => x.name === wi.state)?.category ?? '').toLowerCase();
  if (!['inprogress', 'resolved', 'completed', 'removed'].includes(category)) {
    const target = states.find((x) => x.name.toLowerCase() === 'active') ?? states.find((x) => (x.category ?? '').toLowerCase() === 'inprogress');
    if (target && target.name !== wi.state) {
      fields.state = target.name;
    }
  }
  if (me && wi.assignedTo?.email?.toLowerCase() !== me.email.toLowerCase()) {
    fields.assignee = me.email;
  }
  return fields;
}

/**
 * Fields that move a flow task forward: `review` while its pull request is reviewed (a state named like Review, else `reviewState`),
 * `closed` when it is finished, with no remaining work and its completed work filled in so the process lets it close.
 * Finished or removed tasks are left alone.
 */
export function progressFields(
  wi: { state: string; originalEstimate?: number; remainingWork?: number; completedWork?: number },
  states: { name: string; category?: string }[],
  target: 'review' | 'closed',
  reviewState?: string,
): FieldUpdate {
  const categoryOf = (name: string): string => (states.find((x) => x.name === name)?.category ?? '').toLowerCase();
  const current = categoryOf(wi.state);
  if (current === 'completed' || current === 'removed') {
    return {};
  }
  if (target === 'review') {
    if (current === 'resolved') {
      return {};
    }
    const to = states.find((x) => /review/i.test(x.name)) ?? states.find((x) => x.name === reviewState);

    return to && to.name !== wi.state ? { state: to.name } : {};
  }
  const to = states.find((x) => categoryOf(x.name) === 'completed') ?? states.find((x) => /^(closed|done)$/i.test(x.name));
  if (!to) {
    return {};
  }
  // Closing requires Completed Work; the estimate is the best guess of the time spent.
  const completed: FieldUpdate = wi.completedWork ? {} : { completedWork: String(wi.originalEstimate ?? wi.remainingWork ?? 0) };

  return { remainingWork: '0', ...completed, state: to.name };
}

/** Returns who holds the item when it is assigned to someone other than `me`; an unknown `me` counts as someone else. */
export function takenBy(item: Pick<WorkItem, 'assignedTo'>, me: Identity | undefined): string | undefined {
  const a = item.assignedTo;
  if (!a) {
    return undefined;
  }
  const same = (x?: string, y?: string): boolean => !!x && !!y && x.trim().toLowerCase() === y.trim().toLowerCase();
  return same(a.email, me?.email) || same(a.name, me?.name) || same(a.email, me?.name) ? undefined : a.name;
}
