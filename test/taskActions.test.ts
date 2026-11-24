import { describe, expect, it } from 'vitest';
import { taskActions } from '../server/trackers/taskActions';

const task = (title: string, state = 'New', type = 'Task') => ({ type, title, state });

describe('taskActions', () => {
  it('offers every action on an open dev task', () => {
    expect(taskActions(task('Create the endpoint'))).toEqual({ implement: true, test: ['local', 'dev', 'staging'], deploy: ['stg', 'prd'] });
  });

  it('keeps tests and deploys but not Implement on a closed dev task', () => {
    expect(taskActions(task('Create the endpoint', 'Closed'))).toEqual({ implement: false, test: ['local', 'dev', 'staging'], deploy: ['stg', 'prd'] });
  });

  it('only offers the action a process task stands for', () => {
    expect(taskActions(task('Technical test'))).toEqual({ implement: false, test: ['dev'], deploy: [] });
    expect(taskActions(task('FA/Technical test'))).toEqual({ implement: false, test: ['dev'], deploy: [] });
    expect(taskActions(task('FA Test'))).toEqual({ implement: false, test: ['staging'], deploy: [] });
    expect(taskActions(task('Deploy to stg'))).toEqual({ implement: false, test: [], deploy: ['stg'] });
    expect(taskActions(task('Deploy to prd'))).toEqual({ implement: false, test: [], deploy: ['prd'] });
    expect(taskActions(task('Deploy VendorExperience MFE to Production'))).toEqual({ implement: false, test: [], deploy: ['prd'] });
  });

  it('offers nothing on bookkeeping and removed tasks', () => {
    const none = { implement: false, test: [], deploy: [] };
    for (const title of ['Tasking', 'Non-Functional Requirements', 'Deploy to dev', 'Done']) {
      expect(taskActions(task(title))).toEqual(none);
    }
    expect(taskActions(task('Create the endpoint', 'Removed'))).toEqual(none);
  });

  it('leaves anything but a task alone', () => {
    expect(taskActions(task('FA Test', 'New', 'User Story'))).toBeUndefined();
  });
});
