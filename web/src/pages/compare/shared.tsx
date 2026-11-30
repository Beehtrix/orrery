import type { BadgeVariant } from '@/components/ui/badge';
import { Badge } from '@/components/ui/badge';
import type { CandidateRecord, CandidateStatus, ComparisonRecord, ComparisonStatus, CostInfo, WorkflowId } from '../../../../server/compare/types';

export type {
  CandidateStatus,
  CandidateMetrics,
  CandidateRecord,
  CandidateSpec,
  ComparisonRecord,
  ComparisonView,
  Judgement,
  JudgeSpec,
  Strategy,
  TaskKind,
  TaskSpec,
  WorkflowId,
} from '../../../../server/compare/types';

/** What GET /api/compare/meta tells the form. */
export interface CompareMeta {
  engines: { id: string; label: string; kind: 'acp' | 'api'; model?: string }[];
  repos: string[];
  servers: { name: string; title?: string; envTag: string }[];
  workflows: { id: WorkflowId; label: string; version?: string }[];
  criteria: Record<string, { id: string; label: string; hint: string }[]>;
  limits: { reserveCpu: number; reserveMemMb: number; criticalMemMb: number; maxConcurrent: number };
  host: HostSnapshot;
  running: number;
  maxCandidates: number;
  minCandidates: number;
}

export interface HostSnapshot {
  cpuCores: number;
  cpuBusy: number;
  memTotalMb: number;
  memAvailableMb: number;
  gpu?: { name: string; memTotalMb: number; memFreeMb: number; utilization: number };
  limitedBy: 'host' | 'container';
  platform: string;
}

export interface CapacityPlan {
  host: HostSnapshot;
  safeParallel: number;
  hardLimit: number;
  requested: number;
  recommended: number;
  concurrency: number;
  verdict: 'ok' | 'warn' | 'block';
  reasons: string[];
  needs: { cpu: number; memMb: number };
  loads: { cpu: number; memMb: number; note: string; exclusive?: string }[];
}

export const usd = (n?: number): string => {
  if (n === undefined) {
    return 'n/a';
  }
  return n < 0.01 ? `$${n.toFixed(4)}` : n < 10 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`;
};

export const costText = (c: CostInfo): string => {
  if (c.usd !== undefined) {
    return `${usd(c.usd)}${c.source === 'estimated' ? ' (est.)' : ''}`;
  }
  return c.amount !== undefined ? `${c.amount.toFixed(4)} ${c.currency ?? ''}`.trim() : 'n/a';
};

export const COST_SOURCE: Record<CostInfo['source'], string> = {
  reported: 'Reported by the engine',
  'copilot-credits': 'Copilot AI credits at $0.01 each',
  estimated: 'Estimated from the tokens and the price you entered',
  unknown: 'The engine reports no cost and no price was entered: add a price per million tokens to estimate it',
};

export function duration(ms?: number): string {
  if (!ms || ms < 0) {
    return '-';
  }
  const s = Math.round(ms / 1000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export const tokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString();

export const mb = (n: number): string => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`);

const CANDIDATE_VARIANT: Record<CandidateStatus, BadgeVariant> = {
  queued: 'secondary',
  preparing: 'info',
  running: 'info',
  verifying: 'info',
  done: 'success',
  incomplete: 'warning',
  failed: 'destructive',
  stopped: 'warning',
  skipped: 'secondary',
};

export function CandidateStatusBadge({ status }: { status: CandidateStatus }) {
  return <Badge variant={CANDIDATE_VARIANT[status]}>{status}</Badge>;
}

const COMPARISON_VARIANT: Record<ComparisonStatus, BadgeVariant> = {
  running: 'info',
  judging: 'info',
  done: 'success',
  failed: 'destructive',
  stopped: 'warning',
};

export function ComparisonStatusBadge({ status }: { status: ComparisonStatus }) {
  return <Badge variant={COMPARISON_VARIANT[status]}>{status}</Badge>;
}

export const isWorking = (c: Pick<CandidateRecord, 'status'>): boolean => ['queued', 'preparing', 'running', 'verifying'].includes(c.status);

export const TASK_LABELS: Record<ComparisonRecord['task']['kind'], string> = {
  implement: 'Implement',
  investigate: 'Investigate',
  custom: 'Custom prompt',
};
