import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.HOST_WORKSPACE = '/host';
process.env.HOST_WORKSPACE_PATH = 'C:\\Projects';
process.env.ORRERY_CONTAINER_NAME = 'orrery';

const { fromHostPath, toHostPath, vscodeContainerUrl, vscodeFolderUrl, vscodeUrlFor } = await import('../server/git');
const { handoffPrompt, writeHandoffPrompt } = await import('../server/runs/prompts');

describe('host paths and VS Code links', () => {
  it('maps container paths under the mounted folder to Windows paths', () => {
    expect(toHostPath('/host/_orrery/billing/AB-123')).toBe('C:\\Projects\\_orrery\\billing\\AB-123');
    expect(toHostPath('/host')).toBe('C:\\Projects');
    expect(toHostPath('/data/worktrees/billing/AB-123')).toBeUndefined();
    expect(toHostPath('/hostile/x')).toBeUndefined();
  });

  it('maps Windows paths under the mounted folder back to container paths', () => {
    expect(fromHostPath('C:\\Projects\\_orrery\\billing\\AB-123\\src\\a.ts')).toBe('/host/_orrery/billing/AB-123/src/a.ts');
    expect(fromHostPath('c:/projects')).toBe('/host');
    expect(fromHostPath('C:\\ProjectsOther\\x')).toBeUndefined();
    expect(fromHostPath('D:\\Repos\\x')).toBeUndefined();
  });

  it('builds vscode:// links', () => {
    expect(vscodeFolderUrl('C:\\Projects\\_orrery\\billing\\AB-1')).toBe('vscode://file/C:/Projects/_orrery/billing/AB-1?windowId=_blank');
    const url = vscodeContainerUrl('/data/worktrees/billing/AB-1');
    const hex = /attached-container\+([0-9a-f]+)\//.exec(url)?.[1] ?? '';
    expect(JSON.parse(Buffer.from(hex, 'hex').toString())).toEqual({ containerName: '/orrery' });
    expect(url.endsWith('/data/worktrees/billing/AB-1?windowId=_blank')).toBe(true);
  });

  it('opens host folders on the host and falls back to the container for the data volume', () => {
    expect(vscodeUrlFor('/host/_orrery/billing/AB-1')).toBe('vscode://file/C:/Projects/_orrery/billing/AB-1?windowId=_blank');
    expect(vscodeUrlFor('/data/worktrees/billing/AB-1')).toContain('vscode://vscode-remote/attached-container+');
  });
});

describe('VS Code hand-off', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
    mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# git ls-files --others --exclude-from=.git/info/exclude');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = {
    workItem: { id: 42, key: 'AB#42', type: 'Task', title: 'Add "retry" policy', state: 'New', url: 'u', source: 'sprint' as const, parentId: 7 },
    parent: {
      id: 7,
      type: 'User Story',
      title: 'Resilient payments',
      state: 'Active',
      url: 'u',
      source: 'sprint' as const,
      acceptanceCriteria: '<p>Retries 3 times</p>',
    },
    branch: 'AB#42',
    baseBranch: 'main',
    adoProject: 'P',
    stateAfterPullRequest: 'Resolved',
  };

  it('writes an agent-mode prompt with the task and its parent', () => {
    const text = handoffPrompt(ctx);
    expect(text.startsWith('---\nmode: agent\n')).toBe(true);
    expect(text).toContain('AB#42');
    expect(text).toContain('titled "AB#42 Add \'retry\' policy"');
    expect(text).toContain('Retries 3 times');
  });

  it('keeps the prompt file out of git, once', () => {
    writeHandoffPrompt(dir, 'ab-42', 'x');
    writeHandoffPrompt(dir, 'ab-42', 'y');
    expect(readFileSync(path.join(dir, '.github', 'prompts', 'ab-42.prompt.md'), 'utf8')).toBe('y');
    const exclude = readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').split('\n');
    expect(exclude.filter((l) => l === '.github/prompts/ab-42.prompt.md')).toHaveLength(1);
  });
});
