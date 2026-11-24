import type { DeployEnv } from '../deploy/ado.js';
import { deployTaskEnv } from '../deploy/releases.js';
import { isFaTestTask, isProcessTask as isFlowProcessTask, processStepOf } from '../flows/types.js';
import type { TestEnvironment } from '../runs/prompts.js';
import { isProcessTask } from './estimate.js';
import { isOpenState } from './common.js';
import type { WorkItem } from './types.js';

/** What the Work items page offers on a task: Implement, the test environments and the deploy environments. */
export interface TaskActions {
  implement: boolean;
  test: TestEnvironment[];
  deploy: DeployEnv[];
}

const ALL_TESTS: TestEnvironment[] = ['local', 'dev', 'staging'];
const ALL_DEPLOYS: DeployEnv[] = ['stg', 'prd'];

/**
 * Process tasks (Technical test, FA test, Deploy to stg...) only get the action they stand for and are never implemented;
 * bookkeeping tasks (Tasking, Non-Functional Requirements, Deploy to dev, Done) get none. Undefined for anything but a task.
 */
export function taskActions(item: Pick<WorkItem, 'type' | 'title' | 'state'>): TaskActions | undefined {
  if (item.type.toLowerCase() !== 'task') {
    return undefined;
  }
  const none: TaskActions = { implement: false, test: [], deploy: [] };
  if (item.state.toLowerCase() === 'removed') {
    return none;
  }
  if (isFaTestTask(item.title)) {
    return { ...none, test: ['staging'] };
  }
  if (processStepOf(item.title) === 'technical-test') {
    return { ...none, test: ['dev'] };
  }
  const deployEnv = deployTaskEnv(item.title);
  if (deployEnv) {
    return { ...none, deploy: [deployEnv] };
  }
  if (isFlowProcessTask(item.title) || isProcessTask(item.title)) {
    return none;
  }
  return { implement: isOpenState(item.state), test: ALL_TESTS, deploy: ALL_DEPLOYS };
}

export const withTaskActions = <T extends WorkItem>(item: T): T & { actions?: TaskActions } => ({ ...item, actions: taskActions(item) });
