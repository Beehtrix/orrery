import { describe, expect, it } from 'vitest';
import type { TestFinding } from '../server/engine/types';
import { acceptedHtml, fixTaskHtml, splitDecisions } from '../server/flows/findings';
import { DEFAULT_TEMPLATES, fixCycleSteps, stepKey } from '../server/flows/types';

const findings: TestFinding[] = [
  { id: 'TC1', title: 'Name too long accepted', severity: 'major', expected: '400', actual: '200', evidence: 'https://app.datadoghq.com/logs?x=1' },
  { id: 'TC2', title: 'Wrong <b>error</b> code', severity: 'minor' },
];

describe('test findings decisions', () => {
  it('splits fix and accept decisions', () => {
    const r = splitDecisions(findings, [
      { id: 'TC1', action: 'fix' },
      { id: 'TC2', action: 'accept', reason: ' Known vendor limit ' },
    ]);
    expect(r.fix.map((f) => f.id)).toEqual(['TC1']);
    expect(r.accept).toEqual([{ ...findings[1], reason: 'Known vendor limit' }]);
  });

  it.each([
    [[{ id: 'TC1', action: 'fix' as const }], 'Choose Fix or Accept for TC2.'],
    [
      [
        { id: 'TC1', action: 'fix' as const },
        { id: 'TC2', action: 'accept' as const, reason: '  ' },
      ],
      'Give a reason for every accepted finding.',
    ],
  ])('rejects incomplete decisions', (decisions, message) => {
    expect(() => splitDecisions(findings, decisions)).toThrow(message);
  });

  it('escapes the HTML of work item texts', () => {
    expect(fixTaskHtml(findings, 'https://wiki/page', 1)).toContain('Wrong &lt;b&gt;error&lt;/b&gt; code');
    expect(fixTaskHtml(findings, 'https://wiki/page', 1)).toContain('<a href="https://app.datadoghq.com/logs?x=1">');
    expect(acceptedHtml([{ ...findings[1], reason: 'a "b"' }], undefined)).toContain('Accepted because: a &quot;b&quot;');
  });
});

describe('fix cycle steps', () => {
  const standard = DEFAULT_TEMPLATES.find((t) => t.id === 'standard')!.steps;

  it('codes, merges, waits for dev and re-tests', () => {
    const steps = fixCycleSteps(standard, { taskId: 10, state: { workItemId: 15, workItemTitle: 'Technical test' } }, 99, 1);
    expect(steps.map((s) => [s.kind, s.taskId])).toEqual([
      ['implement', 99],
      ['pr-review', 99],
      ['merge', 99],
      ['wait-dev', 10],
      ['technical-test', 10],
    ]);
    expect(steps.every((s) => s.state?.fix === 1 && s.status === 'pending')).toBe(true);
    expect(steps[4].state).toMatchObject({ workItemId: 15, fix: 1 });
  });

  it('keeps fix steps apart from the template steps of the same task', () => {
    const [, , , waitDev, retest] = fixCycleSteps(standard, { taskId: 10 }, 99, 2);
    expect(stepKey(retest)).toBe('technical-test:10:fix2');
    expect(stepKey(waitDev)).not.toBe(stepKey({ kind: 'wait-dev', taskId: 10 }));
  });

  it('only adds the pull request steps the template has', () => {
    const steps = fixCycleSteps(
      [
        { kind: 'implement', scope: 'each-task' },
        { kind: 'technical-test', scope: 'once' },
      ],
      { taskId: 10 },
      99,
      1,
    );
    expect(steps.map((s) => s.kind)).toEqual(['implement', 'technical-test']);
  });
});
