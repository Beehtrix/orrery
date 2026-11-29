import { describe, expect, it } from 'vitest';
import {
  type CandidateLoad,
  DEFAULT_LIMITS,
  type HostSnapshot,
  canStartNow,
  estimateLoad,
  localEndpoint,
  parseCpuMax,
  parseMeminfoAvailable,
  planCapacity,
} from '../server/compare/capacity';

const host = (over: Partial<HostSnapshot> = {}): HostSnapshot => ({
  cpuCores: 8,
  cpuBusy: 0,
  memTotalMb: 16_384,
  memAvailableMb: 12_000,
  limitedBy: 'host',
  platform: 'linux',
  sampledAt: 0,
  ...over,
});

const agent: CandidateLoad = { cpu: 1, memMb: 1400, note: 'agent' };
const agents = (n: number): CandidateLoad[] => Array.from({ length: n }, () => agent);

describe('reading the machine', () => {
  it('reads the CPU limit of a container', () => {
    expect(parseCpuMax('200000 100000\n')).toBe(2);
    expect(parseCpuMax('150000 100000')).toBe(1.5);
    expect(parseCpuMax('max 100000')).toBeUndefined();
  });

  it('reads the memory that is available from /proc/meminfo', () => {
    const text = 'MemTotal:       16384000 kB\nMemFree:          200000 kB\nMemAvailable:    8192000 kB\n';
    expect(parseMeminfoAvailable(text)).toBe(8000);
    expect(parseMeminfoAvailable('nothing')).toBeUndefined();
  });

  it('recognises model servers on this machine or its network', () => {
    expect(localEndpoint('http://host.docker.internal:11434/v1/chat/completions')).toBe('host.docker.internal:11434');
    expect(localEndpoint('http://localhost:1234/v1')).toBe('localhost:1234');
    expect(localEndpoint('http://192.168.1.20:8000/v1')).toBe('192.168.1.20:8000');
    expect(localEndpoint('https://api.openai.com/v1/chat/completions')).toBeUndefined();
    expect(localEndpoint('not a url')).toBeUndefined();
  });
});

describe('estimating what a candidate needs', () => {
  it('counts a coding agent as heavy and a remote API as light', () => {
    const coding = estimateLoad({ kind: 'acp', task: 'implement', label: 'a' });
    const reading = estimateLoad({ kind: 'acp', task: 'investigate', label: 'a' });
    const remote = estimateLoad({ kind: 'api', endpoint: 'https://api.openai.com/v1/chat/completions', task: 'investigate', label: 'a' });
    expect(coding.memMb).toBeGreaterThan(reading.memMb);
    expect(reading.memMb).toBeGreaterThan(remote.memMb);
  });

  it('gives candidates on one local model server the same exclusive resource', () => {
    const a = estimateLoad({ kind: 'api', endpoint: 'http://localhost:11434/v1', task: 'investigate', label: 'a' });
    const b = estimateLoad({ kind: 'api', endpoint: 'http://localhost:11434/v1', task: 'investigate', label: 'b' });
    expect(a.exclusive).toBeDefined();
    expect(a.exclusive).toBe(b.exclusive);
  });
});

describe('planning the capacity', () => {
  it('says ok when everything fits with room to spare', () => {
    const plan = planCapacity(host(), agents(3), 3);
    expect(plan.verdict).toBe('ok');
    expect(plan.safeParallel).toBeGreaterThanOrEqual(3);
  });

  it('warns when it fits in memory but not with the reserve for the app', () => {
    // 2 agents need 2800 MB; 3800 MB is free, but 1536 MB stay reserved for the app: 2264 usable, 3288 before memory runs out
    const plan = planCapacity(host({ memAvailableMb: 3800 }), agents(2), 2);
    expect(plan.verdict).toBe('warn');
    expect(plan.safeParallel).toBe(1);
    expect(plan.hardLimit).toBe(2);
    expect(plan.recommended).toBe(1);
    expect(plan.reasons.join(' ')).toMatch(/one after another/i);
  });

  it('blocks when memory would run out', () => {
    const plan = planCapacity(host({ memAvailableMb: 3000 }), agents(4), 4);
    expect(plan.verdict).toBe('block');
    expect(plan.hardLimit).toBeLessThan(4);
  });

  it('blocks even one agent when there is not enough memory for it', () => {
    const plan = planCapacity(host({ memAvailableMb: 800 }), agents(2), 1);
    expect(plan.verdict).toBe('block');
    expect(plan.hardLimit).toBe(0);
    expect(plan.recommended).toBe(1);
  });

  it('accepts running one after another where parallel is refused', () => {
    const tight = host({ memAvailableMb: 3000 });
    expect(planCapacity(tight, agents(4), 4).verdict).toBe('block');
    expect(planCapacity(tight, agents(4), 1).verdict).not.toBe('block');
  });

  it('counts the CPU other programs use', () => {
    const idle = planCapacity(host({ cpuCores: 4 }), agents(3), 3);
    const busy = planCapacity(host({ cpuCores: 4, cpuBusy: 0.9 }), agents(3), 3);
    expect(busy.safeParallel).toBeLessThan(idle.safeParallel);
  });

  it('respects the limit the user set', () => {
    const plan = planCapacity(host(), agents(4), 4, { ...DEFAULT_LIMITS, maxConcurrent: 2 });
    expect(plan.verdict).toBe('block');
    expect(plan.reasons[0]).toMatch(/limit is 2/);
    expect(plan.safeParallel).toBe(2);
    expect(plan.recommended).toBe(2);
  });

  it('runs candidates that share a local model server one at a time without calling it a memory problem', () => {
    const local: CandidateLoad = { cpu: 0.5, memMb: 400, exclusive: 'model:localhost:11434', note: 'local' };
    const plan = planCapacity(host(), [local, local, local], 3);
    expect(plan.requested).toBe(1);
    expect(plan.verdict).toBe('ok');
    expect(plan.reasons.join(' ')).toMatch(/same local model server/);
  });

  it('lets a local model run beside an agent', () => {
    const local: CandidateLoad = { cpu: 0.5, memMb: 400, exclusive: 'model:localhost:11434', note: 'local' };
    const plan = planCapacity(host(), [local, local, agent], 3);
    expect(plan.requested).toBe(2);
    expect(plan.verdict).toBe('ok');
  });

  it('uses the container limits it is given, not the machine behind them', () => {
    const plan = planCapacity(host({ cpuCores: 2, memTotalMb: 4096, memAvailableMb: 3500, limitedBy: 'container' }), agents(3), 3);
    expect(plan.verdict).not.toBe('ok');
    expect(plan.reasons.join(' ')).toMatch(/container limits/);
  });
});

describe('starting a candidate now', () => {
  const running = (startedAt: number): { load: CandidateLoad; startedAt: number }[] => [{ load: agent, startedAt }];

  it('starts the first one even on a busy CPU: waiting would only stall the comparison', () => {
    expect(canStartNow(host({ cpuBusy: 1 }), agent, []).ok).toBe(true);
  });

  it('never starts one, not even the first, when the memory left is below what it needs plus the floor', () => {
    const r = canStartNow(host({ memAvailableMb: 1800 }), agent, []);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/memory/i);
    expect(canStartNow(host({ memAvailableMb: 1950 }), agent, []).ok).toBe(true);
  });

  it('waits for memory, counting what a fresh candidate has not used yet', () => {
    const now = 1_000_000;
    // 2000 MB free looks enough for 1400 + 512, but a candidate started a moment ago will still take ~1400 of it
    const fresh = canStartNow(host({ memAvailableMb: 2000 }), agent, running(now - 5_000), DEFAULT_LIMITS, now);
    expect(fresh.ok).toBe(false);
    expect(fresh.reason).toMatch(/memory/i);
    // once it settled, the free figure is the truth
    expect(canStartNow(host({ memAvailableMb: 2000 }), agent, running(now - 5 * 60_000), DEFAULT_LIMITS, now).ok).toBe(true);
  });

  it('waits when the CPU is saturated', () => {
    const r = canStartNow(host({ cpuBusy: 0.97 }), agent, running(0), DEFAULT_LIMITS, 10 * 60_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/CPU/);
  });

  it('waits for the local model server to be free', () => {
    const local: CandidateLoad = { cpu: 0.5, memMb: 400, exclusive: 'model:x', note: 'local' };
    const r = canStartNow(host(), local, [{ load: local, startedAt: 0 }], DEFAULT_LIMITS, 10 * 60_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/one candidate at a time/);
  });

  it('holds to the limit of candidates at once', () => {
    const r = canStartNow(host(), agent, [...running(0), ...running(0)], { ...DEFAULT_LIMITS, maxConcurrent: 2 }, 10 * 60_000);
    expect(r.ok).toBe(false);
  });
});
