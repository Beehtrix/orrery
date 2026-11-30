import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { execText } from '../util.js';
import type { TaskKind } from './types.js';

/** What the machine (or the container's share of it) can give right now. */
export interface HostSnapshot {
  /** CPU cores usable by the app: the container's limit when it has one. */
  cpuCores: number;
  /** Share of those cores in use right now, 0 to 1. */
  cpuBusy: number;
  memTotalMb: number;
  /** Memory that can be used without swapping or being killed: free plus reclaimable cache, within the container's limit. */
  memAvailableMb: number;
  gpu?: { name: string; memTotalMb: number; memFreeMb: number; utilization: number };
  /** Where the limits came from, for the explanation shown to the user. */
  limitedBy: 'host' | 'container';
  platform: string;
  sampledAt: number;
}

/** What one candidate is expected to use while it runs. */
export interface CandidateLoad {
  /** Cores while working (an agent compiling and testing counts about one). */
  cpu: number;
  memMb: number;
  /** Candidates sharing an exclusive key never run together: one local model endpoint, one GPU. */
  exclusive?: string;
  /** Why this load, shown in the plan. */
  note: string;
}

export interface CapacityLimits {
  /** Cores and memory kept for the app itself, the browser and everything else on the machine. */
  reserveCpu: number;
  reserveMemMb: number;
  /** Never start a candidate when less than this is free: the point where the OS starts killing processes. */
  criticalMemMb: number;
  /** Your own cap on candidates at once; 0 means no cap beyond the machine's. */
  maxConcurrent: number;
}

export const DEFAULT_LIMITS: CapacityLimits = { reserveCpu: 1, reserveMemMb: 1536, criticalMemMb: 512, maxConcurrent: 0 };

export type Verdict = 'ok' | 'warn' | 'block';

export interface CapacityPlan {
  host: HostSnapshot;
  limits: CapacityLimits;
  loads: CandidateLoad[];
  /** Candidates that fit at once without slowing the machine. */
  safeParallel: number;
  /** The most that could run at once before memory runs out; beyond it the app refuses. */
  hardLimit: number;
  /** What was asked for (candidates at once). */
  requested: number;
  /** What the app suggests: as many as are safe, one at a time when little fits. */
  recommended: number;
  verdict: Verdict;
  /** Plain explanation, one line each. */
  reasons: string[];
  /** Total the requested parallelism needs. */
  needs: { cpu: number; memMb: number };
}

const MB = 1024 * 1024;

// ---------- reading the machine ----------

/** `cpu.max` of cgroup v2: "max 100000" (no limit) or "200000 100000" (two cores). */
export function parseCpuMax(text: string): number | undefined {
  const [quota, period] = text.trim().split(/\s+/);
  const q = Number(quota);
  const p = Number(period);
  return quota !== 'max' && Number.isFinite(q) && Number.isFinite(p) && p > 0 && q > 0 ? q / p : undefined;
}

/** `MemAvailable` of /proc/meminfo in MB. */
export function parseMeminfoAvailable(text: string): number | undefined {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
  return m ? Math.round(Number(m[1]) / 1024) : undefined;
}

const NO_LIMIT = 2 ** 60;

function readNumber(file: string): number | undefined {
  try {
    const text = readFileSync(file, 'utf8').trim();
    const n = Number(text);
    return text !== 'max' && Number.isFinite(n) && n < NO_LIMIT ? n : undefined;
  } catch {
    return undefined;
  }
}

function readText(file: string): string | undefined {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** The container's CPU and memory limits (cgroup v2, then v1); undefined where there are none. */
export function containerLimits(): { cpuCores?: number; memLimitMb?: number; memUsedMb?: number } {
  const cpuMax = readText('/sys/fs/cgroup/cpu.max');
  let cpuCores = cpuMax ? parseCpuMax(cpuMax) : undefined;
  if (cpuCores === undefined) {
    const quota = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
    const period = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
    cpuCores = quota && period && quota > 0 ? quota / period : undefined;
  }
  const limit = readNumber('/sys/fs/cgroup/memory.max') ?? readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const used = readNumber('/sys/fs/cgroup/memory.current') ?? readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  return { cpuCores, memLimitMb: limit ? Math.round(limit / MB) : undefined, memUsedMb: used ? Math.round(used / MB) : undefined };
}

function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

/** Share of the CPU busy over a short window (os.loadavg is always zero on Windows). */
async function sampleCpuBusy(windowMs = 250): Promise<number> {
  const a = cpuTimes();
  await new Promise((r) => setTimeout(r, windowMs));
  const b = cpuTimes();
  const total = b.total - a.total;
  return total > 0 ? Math.min(1, Math.max(0, 1 - (b.idle - a.idle) / total)) : 0;
}

async function sampleGpu(): Promise<HostSnapshot['gpu']> {
  try {
    const r = await execText('nvidia-smi', ['--query-gpu=name,memory.total,memory.free,utilization.gpu', '--format=csv,noheader,nounits'], { timeoutMs: 3000 });
    if (r.code !== 0) {
      return undefined;
    }
    const [name, total, free, util] = r.stdout
      .split('\n')[0]
      .split(',')
      .map((s) => s.trim());
    return { name, memTotalMb: Number(total), memFreeMb: Number(free), utilization: Number(util) / 100 };
  } catch {
    return undefined;
  }
}

let cached: { at: number; snapshot: HostSnapshot } | undefined;

/** The machine's state now; samples at most every few seconds. */
export async function sampleHost(maxAgeMs = 3000): Promise<HostSnapshot> {
  if (cached && Date.now() - cached.at < maxAgeMs) {
    return cached.snapshot;
  }
  const container = containerLimits();
  const hostCores = os.availableParallelism();
  const meminfo = readText('/proc/meminfo');
  const hostAvailable = (meminfo ? parseMeminfoAvailable(meminfo) : undefined) ?? Math.round(os.freemem() / MB);
  const hostTotal = Math.round(os.totalmem() / MB);
  const containerAvailable = container.memLimitMb !== undefined && container.memUsedMb !== undefined ? container.memLimitMb - container.memUsedMb : undefined;
  const limited = container.cpuCores !== undefined || container.memLimitMb !== undefined;
  const [cpuBusy, gpu] = await Promise.all([sampleCpuBusy(), sampleGpu()]);
  const snapshot: HostSnapshot = {
    cpuCores: Math.min(hostCores, container.cpuCores ?? hostCores),
    cpuBusy,
    memTotalMb: Math.min(hostTotal, container.memLimitMb ?? hostTotal),
    memAvailableMb: Math.max(0, Math.min(hostAvailable, containerAvailable ?? hostAvailable)),
    gpu,
    limitedBy: limited ? 'container' : 'host',
    platform: process.platform,
    sampledAt: Date.now(),
  };
  cached = { at: Date.now(), snapshot };
  return snapshot;
}

// ---------- what a candidate needs ----------

const LOCAL_HOST = /^(localhost|127\.|0\.0\.0\.0|host\.docker\.internal|\[?::1\]?|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i;

/** An endpoint on this machine or its network: the model runs on a GPU or CPU that the candidates would fight over. */
export function localEndpoint(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    return LOCAL_HOST.test(url.hostname) ? url.host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Expected load of a candidate. These are estimates, measured as typical for a coding agent (the agent process, its language
 * servers and the builds and tests it runs); `limits` and the live check before every start correct for what they miss.
 */
export function estimateLoad(input: { kind: 'acp' | 'api'; endpoint?: string; task: TaskKind; label: string }): CandidateLoad {
  if (input.kind === 'api') {
    const local = input.endpoint ? localEndpoint(input.endpoint) : undefined;
    return local
      ? { cpu: 0.5, memMb: 400, exclusive: `model:${local}`, note: `${input.label}: local model on ${local}, one at a time` }
      : { cpu: 0.15, memMb: 150, note: `${input.label}: remote API, light` };
  }
  return input.task === 'investigate'
    ? { cpu: 0.5, memMb: 800, note: `${input.label}: agent process with tools` }
    : { cpu: 1, memMb: 1400, note: `${input.label}: agent process, builds and tests in its own checkout` };
}

// ---------- planning ----------

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * The group that would run together: candidates taken in run order, skipping those that share an exclusive resource with one
 * already in the group, until `limit` is reached or the next one no longer fits the budget (as the scheduler starts them).
 */
function pickGroup(loads: CandidateLoad[], limit: number, cpu = Infinity, memMb = Infinity): CandidateLoad[] {
  const group: CandidateLoad[] = [];
  const exclusive = new Set<string>();
  let used = { cpu: 0, memMb: 0 };
  for (const load of loads) {
    if (group.length >= limit) {
      break;
    }
    if (load.exclusive && exclusive.has(load.exclusive)) {
      continue;
    }
    if (used.cpu + load.cpu > cpu || used.memMb + load.memMb > memMb) {
      break;
    }
    used = { cpu: used.cpu + load.cpu, memMb: used.memMb + load.memMb };
    if (load.exclusive) {
      exclusive.add(load.exclusive);
    }
    group.push(load);
  }
  return group;
}

/**
 * Decides how many candidates may run at once on this machine.
 * - `ok`: they fit with room to spare.
 * - `warn`: they fit in memory but would slow the machine; the user may confirm.
 * - `block`: memory would run out (the OS or Docker would kill processes, or the host would freeze); the app refuses.
 */
export function planCapacity(host: HostSnapshot, loads: CandidateLoad[], requestedConcurrency: number, limits: CapacityLimits = DEFAULT_LIMITS): CapacityPlan {
  const n = loads.length;
  const cap = limits.maxConcurrent > 0 ? limits.maxConcurrent : n;
  // Candidates sharing a local model server queue behind each other whatever is asked for.
  const lanes = pickGroup(loads, n).length;
  const requested = Math.max(1, Math.min(requestedConcurrency, lanes));

  const usableCpu = Math.max(0, host.cpuCores * (1 - host.cpuBusy) - limits.reserveCpu);
  const usableMem = Math.max(0, host.memAvailableMb - limits.reserveMemMb);
  // Slower is survivable, so CPU may be over-committed by half; memory is not.
  const hardCpu = host.cpuCores * 1.5;
  const hardMem = Math.max(0, host.memAvailableMb - limits.criticalMemMb);

  const safe = pickGroup(loads, cap, usableCpu, usableMem).length;
  const hard = pickGroup(loads, cap, hardCpu, hardMem).length;
  const recommended = Math.max(1, Math.min(safe, lanes));

  const group = pickGroup(loads, requested);
  const needs = { cpu: round1(group.reduce((s, l) => s + l.cpu, 0)), memMb: Math.round(group.reduce((s, l) => s + l.memMb, 0)) };
  const reasons: string[] = [];
  const free = `${Math.round(host.memAvailableMb)} MB free of ${Math.round(host.memTotalMb)} MB, ${round1(host.cpuCores * (1 - host.cpuBusy))} of ${host.cpuCores} cores idle${host.limitedBy === 'container' ? ' (container limits)' : ''}`;

  let verdict: Verdict;
  if (limits.maxConcurrent > 0 && requested > limits.maxConcurrent) {
    verdict = 'block';
    reasons.push(`Your limit is ${limits.maxConcurrent} agent${limits.maxConcurrent === 1 ? '' : 's'} at once (Settings); ${requested} were requested.`);
  } else if (hard === 0) {
    verdict = 'block';
    reasons.push(`Not enough free memory to start even one agent safely: it needs about ${loads[0]?.memMb ?? 0} MB and the machine has ${free}.`);
  } else if (requested <= safe) {
    verdict = 'ok';
    reasons.push(`${requested} at once fits: needs about ${needs.memMb} MB and ${needs.cpu} cores; the machine has ${free}.`);
  } else if (requested <= hard) {
    verdict = 'warn';
    reasons.push(
      `${requested} at once needs about ${needs.memMb} MB and ${needs.cpu} cores, more than the ${Math.round(usableMem)} MB and ${round1(usableCpu)} cores left after keeping a reserve for the app (${free}). It will run, but slowly, and other programs may suffer.`,
    );
  } else {
    verdict = 'block';
    reasons.push(
      `${requested} at once needs about ${needs.memMb} MB, but only ${Math.round(hardMem)} MB can be used before memory runs out (${free}). The machine could freeze or the container be killed.`,
    );
  }
  if (verdict !== 'ok' && recommended < requested) {
    reasons.push(
      recommended <= 1
        ? 'Running them one after another needs the least: each starts when the previous finished.'
        : `${recommended} at once is safe here; the others wait their turn.`,
    );
  }
  const shared = loads.filter((l) => l.exclusive);
  if (shared.length > 1 && new Set(shared.map((l) => l.exclusive)).size < shared.length) {
    reasons.push('Candidates on the same local model server always run one at a time: parallel requests would fight over its GPU and memory.');
  }
  if (host.gpu && host.gpu.memFreeMb < 2048 && shared.length) {
    reasons.push(`The GPU (${host.gpu.name}) has only ${host.gpu.memFreeMb} MB of memory free.`);
  }
  return { host, limits, loads, safeParallel: safe, hardLimit: hard, requested, recommended, verdict, reasons, needs };
}

/** Whether a candidate may start now, given what already runs and has not yet shown up in the machine's memory figures. */
export function canStartNow(
  host: HostSnapshot,
  next: CandidateLoad,
  running: { load: CandidateLoad; startedAt: number }[],
  limits: CapacityLimits = DEFAULT_LIMITS,
  now = Date.now(),
): { ok: boolean; reason?: string } {
  const busy = running.find((r) => r.load.exclusive && r.load.exclusive === next.exclusive);
  if (busy) {
    return { ok: false, reason: `Waiting for ${busy.load.exclusive?.replace(/^model:/, '')} to be free: one candidate at a time per local model server.` };
  }
  if (limits.maxConcurrent > 0 && running.length >= limits.maxConcurrent) {
    return { ok: false, reason: `Waiting: your limit is ${limits.maxConcurrent} at once.` };
  }
  // A candidate that just started has not used its memory yet; count what it is still expected to take.
  const RAMP_MS = 90_000;
  const pending = running.reduce((s, r) => s + r.load.memMb * Math.max(0, 1 - (now - r.startedAt) / RAMP_MS), 0);
  const free = host.memAvailableMb - pending;
  if (free < next.memMb + limits.criticalMemMb) {
    return {
      ok: false,
      reason: `Waiting for memory: needs about ${next.memMb} MB, ${Math.max(0, Math.round(free - limits.criticalMemMb))} MB can be used right now.`,
    };
  }
  // With nothing of ours running, a busy CPU is not a reason to wait: it would only slow the candidate down, and nothing may free it.
  if (running.length > 0 && host.cpuBusy > 0.92) {
    return { ok: false, reason: 'Waiting for the CPU to calm down (over 92% busy).' };
  }
  return { ok: true };
}
