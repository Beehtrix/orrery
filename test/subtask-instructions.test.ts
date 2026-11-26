import { describe, expect, it } from 'vitest';
import { subtaskerPrompt, taskerPrompt } from '../server/runs/prompts';

type Ctx = Parameters<typeof subtaskerPrompt>[0];

const ctx = {
  workItem: { id: 7, type: 'User Story', title: 'Story', state: 'Approved' },
  branch: 'b',
  baseBranch: 'main',
  trackerContext: 'Azure DevOps project Acme',
  stateAfterPullRequest: 'Resolved',
} as Ctx;

describe('subtask instructions', () => {
  it('adds the human instructions to both interactive prompts', () => {
    expect(subtaskerPrompt(ctx, false, '  One task per repository  ')).toContain('<human-instructions>\nOne task per repository\n</human-instructions>');
    expect(taskerPrompt(ctx, 'interactive', undefined, 'Keep the UI separate')).toContain('Keep the UI separate');
  });

  it('leaves the prompt unchanged without instructions', () => {
    expect(subtaskerPrompt(ctx)).not.toContain('human-instructions');
    expect(subtaskerPrompt(ctx, false, '   ')).toBe(subtaskerPrompt(ctx));
  });
});
