import { describe, expect, it } from 'vitest';
import { commentTexts, resolveOp, unwrapEnvelopes } from '../server/trackers/azure-devops/workItems';
import { decide } from '../server/runs/permission';

describe('permission policy', () => {
  const ctx = { workdir: '/data/worktrees/repo/AB-1', branch: 'AB#1', readOnly: false, noPush: false };

  it('allows edits only inside the working folder', () => {
    expect(decide(ctx, { kind: 'edit', paths: ['src/a.ts'] }).decision).toBe('allow');
    expect(decide(ctx, { kind: 'edit', paths: ['/etc/passwd'] }).decision).toBe('deny');
    expect(decide({ ...ctx, readOnly: true }, { kind: 'edit', paths: ['src/a.ts'] }).decision).toBe('deny');
  });

  it('controls git push', () => {
    expect(decide(ctx, { kind: 'execute', rawInput: { command: 'git push origin AB#1' }, paths: [] }).decision).toBe('allow');
    expect(decide(ctx, { kind: 'execute', rawInput: { command: 'git push --force origin AB#1' }, paths: [] }).decision).toBe('ask');
    expect(decide({ ...ctx, noPush: true }, { kind: 'execute', rawInput: { command: 'git push origin AB#1' }, paths: [] }).decision).toBe('deny');
    expect(decide({ ...ctx, branch: undefined }, { kind: 'execute', rawInput: { command: 'git push origin main' }, paths: [] }).decision).toBe('ask');
    expect(
      decide({ ...ctx, branch: undefined, level: 'autonomous' }, { kind: 'execute', rawInput: { command: 'git push origin main' }, paths: [] }).decision,
    ).toBe('deny');
  });

  it.each([
    'git push origin AB#1:main',
    'git push origin HEAD:main # AB#1',
    'git push +AB#1:AB#1',
    'git push origin +AB#1',
    'git push --delete origin AB#1',
    'git -C /data/repos/other push origin AB#1',
    'git push origin AB#1 && rm -rf /',
  ])('does not accept "%s" as the push of the work item branch', (command) => {
    expect(decide(ctx, { kind: 'execute', rawInput: { command }, paths: [] }).decision).toBe('ask');
  });

  it('accepts a plain push of the work item branch, with an upstream flag', () => {
    expect(decide(ctx, { kind: 'execute', rawInput: { command: 'git push -u origin AB#1' }, paths: [] }).decision).toBe('allow');
  });

  it.each(['rm --recursive --force /', 'rm -r -f /', 'rm -fr /', 'find . -delete'])('asks before "%s"', (command) => {
    expect(decide(ctx, { kind: 'execute', rawInput: { command }, paths: [] }).decision).toBe('ask');
  });

  it('asks before destructive commands', () => {
    expect(decide(ctx, { kind: 'execute', rawInput: { command: 'rm -rf /' }, paths: [] }).decision).toBe('ask');
    expect(decide(ctx, { kind: 'execute', rawInput: { command: 'npm test' }, paths: [] }).decision).toBe('allow');
  });

  it.each([
    ['rm -rf /tmp/pgprobe && dotnet test src/X.csproj', 'allow'],
    ['rm -rf ve orgs.json last-response.json 2>/dev/null; ls | head -80', 'allow'],
    ['cd /tmp && rm -rf vt && mkdir vt', 'allow'],
    ['rm -rf /tmp/vt/*', 'allow'],
    ['rm -rf .', 'ask'],
    ['rm -rf *', 'ask'],
    ['rm -rf /tmp', 'ask'],
    ['rm -rf ../other', 'ask'],
    ['rm -rf $HOME/x', 'ask'],
    ['rm -rf /tmp/x && git reset --hard', 'ask'],
    ['kubectl delete pod x', 'ask'],
  ])('balanced level: %s -> %s', (command, expected) => {
    expect(decide({ ...ctx, scratch: ['/tmp'] }, { kind: 'execute', rawInput: { command }, paths: [] }).decision).toBe(expected);
  });

  it('applies strict and autonomous levels', () => {
    const scratchDelete = { kind: 'execute', rawInput: { command: 'rm -rf /tmp/vt' }, paths: [] };
    expect(decide({ ...ctx, scratch: ['/tmp'], level: 'strict' }, scratchDelete).decision).toBe('ask');
    expect(decide({ ...ctx, level: 'autonomous' }, { kind: 'execute', rawInput: { command: 'git push --force origin AB#1' }, paths: [] }).decision).toBe(
      'deny',
    );
    expect(decide({ ...ctx, level: 'autonomous' }, { kind: 'execute', rawInput: { command: 'npm test' }, paths: [] }).decision).toBe('allow');
  });
});

describe('ADO MCP helpers', () => {
  it('resolves dispatcher and legacy tools', () => {
    const dispatcher = [{ name: 'wit_work_item', inputSchema: { properties: { action: {}, project: {}, workItemId: {} } } }];
    expect(resolveOp(dispatcher, 'wit_work_item', 'get', { project: 'P', id: 5 })).toEqual({
      tool: dispatcher[0],
      args: { action: 'get', project: 'P', workItemId: 5 },
    });
    const legacy = [{ name: 'wit_work_item_get', inputSchema: { properties: { project: {}, id: {} } } }];
    expect(resolveOp(legacy, 'wit_work_item', 'get', { project: 'P', id: 5 })?.tool.name).toBe('wit_work_item_get');
  });

  it('unwraps untrusted envelopes', () => {
    expect(unwrapEnvelopes('<<abcdef1234>> [UNTRUSTED]\n{"a":1}\n<</abcdef1234>>')).toEqual(['{"a":1}']);
    expect(unwrapEnvelopes('plain')).toEqual(['plain']);
  });

  it('reads comment texts from list_comments, without deleted ones', () => {
    const raw = {
      totalCount: 2,
      comments: [
        { id: 1, text: 'first', createdBy: { displayName: 'A' } },
        { id: 2, text: 'gone', isDeleted: true },
      ],
    };
    expect(commentTexts(raw)).toEqual(['first']);
    expect(commentTexts('no comments')).toEqual(['no comments']);
  });
});
