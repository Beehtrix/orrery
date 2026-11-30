import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.ORRERY_DATA = process.getBuiltinModule('node:fs').mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/orrery-recorder-`);
});
const { CandidateRecorder } = await import('../server/compare/recorder');
const { emptyMetrics } = await import('../server/compare/types');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function recorder() {
  const candidate = {
    id: 'a',
    comparisonId: 'c',
    position: 0,
    spec: { engine: 'x' },
    label: 'a',
    status: 'running' as const,
    engineLabel: 'x',
    metrics: emptyMetrics(),
    updatedAt: 0,
  };
  return { candidate, r: new CandidateRecorder(candidate, () => undefined) };
}

it('counts writing a command as time of the model, and only running it as time in tools', async () => {
  const { candidate, r } = recorder();
  const tap = r.tap();
  await r.step('work', async () => {
    tap.onEvent!({ kind: 'tool', id: 't', status: 'pending', toolKind: 'execute' });
    await vi.advanceTimersByTimeAsync(8000); // the model writes the file
    tap.onPermission!({ paths: [] }, true);
    await vi.advanceTimersByTimeAsync(50_000); // the tests run
    tap.onEvent!({ kind: 'tool', id: 't', status: 'completed' });
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(candidate.metrics).toMatchObject({ modelMs: 10_000, toolMs: 50_000 });
});

it('counts tools that run at the same time once, and one that never ended up to the end of the step', async () => {
  const { candidate, r } = recorder();
  const tap = r.tap();
  await r.step('work', async () => {
    tap.onEvent!({ kind: 'tool', id: 'a', status: 'pending' });
    tap.onEvent!({ kind: 'tool', id: 'b', status: 'pending' });
    tap.onUsage!({ contextUsed: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    tap.onEvent!({ kind: 'tool', id: 'a', status: 'completed' });
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(candidate.metrics).toMatchObject({ modelMs: 0, toolMs: 2000 });
  await r.step('next', () => vi.advanceTimersByTimeAsync(500));
  expect(candidate.metrics.modelMs).toBe(500);
});
