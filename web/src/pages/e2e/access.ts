import type { TaskActions, WorkItem } from '../../types';

export interface E2eSummary {
  count: number;
  status?: string;
}

export type E2eAccess = { kind: 'design' } | { kind: 'run'; environment: 'dev' | 'staging' } | undefined;

/**
 * Stories, bugs, dev tasks still to implement and tasks that already have tests design end-to-end tests;
 * Technical and FA test tasks run the tests of their story; other tasks (deploy, bookkeeping, closed) have none.
 */
export function e2eAccess(item: Pick<WorkItem, 'type' | 'context'>, actions: TaskActions | undefined, own: E2eSummary | undefined): E2eAccess {
  if (item.context) {
    return undefined;
  }
  if (item.type.toLowerCase() !== 'task') {
    return { kind: 'design' };
  }
  if (!actions) {
    return own ? { kind: 'design' } : undefined;
  }
  const [only] = actions.test;
  if (!actions.implement && !actions.deploy.length && actions.test.length === 1 && (only === 'dev' || only === 'staging')) {
    return { kind: 'run', environment: only };
  }
  return actions.implement || own ? { kind: 'design' } : undefined;
}
