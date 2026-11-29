import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { all, one, run as dbRun, transaction } from '../db.js';
import { mask } from '../util.js';
import type { CandidateRecord, ComparisonRecord } from './types.js';

interface ComparisonRow {
  id: string;
  created_at: number;
  updated_at: number;
  status: ComparisonRecord['status'];
  data: string;
}

interface CandidateRow {
  id: string;
  comparison_id: string;
  position: number;
  updated_at: number;
  status: CandidateRecord['status'];
  data: string;
}

const toComparison = (r: ComparisonRow): ComparisonRecord => ({
  ...(JSON.parse(r.data) as ComparisonRecord),
  id: r.id,
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toCandidate = (r: CandidateRow): CandidateRecord => ({
  ...(JSON.parse(r.data) as CandidateRecord),
  id: r.id,
  comparisonId: r.comparison_id,
  position: r.position,
  status: r.status,
  updatedAt: r.updated_at,
});

/** Files kept for one candidate: events.jsonl, changes.patch, answer.md, verify.log. */
export function candidateDir(comparisonId: string, candidateId: string): string {
  return path.join(paths.compare, safeName(comparisonId), safeName(candidateId));
}

const safeName = (id: string): string => id.replace(/[^\w.-]/g, '_');

export const store = {
  listComparisons(limit = 100): ComparisonRecord[] {
    return all<ComparisonRow>('SELECT * FROM comparisons ORDER BY created_at DESC LIMIT ?', limit).map(toComparison);
  },

  getComparison(id: string): ComparisonRecord | undefined {
    const row = one<ComparisonRow>('SELECT * FROM comparisons WHERE id = ?', id);
    return row ? toComparison(row) : undefined;
  },

  saveComparison(c: ComparisonRecord): void {
    c.updatedAt = Date.now();
    const data = JSON.stringify({ ...c, id: undefined, status: undefined, createdAt: undefined, updatedAt: undefined });
    dbRun(
      `INSERT INTO comparisons(id, created_at, updated_at, status, data) VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status, data = excluded.data`,
      c.id,
      c.createdAt,
      c.updatedAt,
      c.status,
      data,
    );
  },

  candidates(comparisonId: string): CandidateRecord[] {
    return all<CandidateRow>('SELECT * FROM comparison_candidates WHERE comparison_id = ? ORDER BY position', comparisonId).map(toCandidate);
  },

  getCandidate(id: string): CandidateRecord | undefined {
    const row = one<CandidateRow>('SELECT * FROM comparison_candidates WHERE id = ?', id);
    return row ? toCandidate(row) : undefined;
  },

  saveCandidate(c: CandidateRecord): void {
    c.updatedAt = Date.now();
    const data = JSON.stringify({ ...c, id: undefined, comparisonId: undefined, position: undefined, status: undefined, updatedAt: undefined });
    dbRun(
      `INSERT INTO comparison_candidates(id, comparison_id, position, updated_at, status, data) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, status = excluded.status, data = excluded.data`,
      c.id,
      c.comparisonId,
      c.position,
      c.updatedAt,
      c.status,
      data,
    );
  },

  create(comparison: ComparisonRecord, candidates: CandidateRecord[]): void {
    transaction(() => {
      this.saveComparison(comparison);
      candidates.forEach((c) => this.saveCandidate(c));
    });
  },

  remove(id: string): void {
    transaction(() => {
      dbRun('DELETE FROM comparison_candidates WHERE comparison_id = ?', id);
      dbRun('DELETE FROM comparisons WHERE id = ?', id);
    });
    rmSync(path.join(paths.compare, safeName(id)), { recursive: true, force: true });
  },

  /** Comparisons the app was stopped in the middle of cannot continue: their agents died with it. */
  markInterrupted(): number {
    const stale = all<ComparisonRow>("SELECT * FROM comparisons WHERE status IN ('running', 'judging')");
    for (const row of stale) {
      const c = toComparison(row);
      for (const cand of this.candidates(c.id)) {
        if (['queued', 'preparing', 'running', 'verifying'].includes(cand.status)) {
          cand.status = cand.status === 'queued' ? 'skipped' : 'stopped';
          cand.error = 'The app stopped while this was running.';
          this.saveCandidate(cand);
        }
      }
      c.status = 'stopped';
      c.endedAt = Date.now();
      this.saveComparison(c);
    }
    return stale.length;
  },
};

// ---------- candidate files ----------

const MAX_FILE = 2 * 1024 * 1024;

export function writeCandidateFile(comparisonId: string, candidateId: string, name: 'changes.patch' | 'answer.md' | 'verify.log', text: string): void {
  const dir = candidateDir(comparisonId, candidateId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), mask(text.slice(0, MAX_FILE)));
}

export function readCandidateFile(
  comparisonId: string,
  candidateId: string,
  name: 'changes.patch' | 'answer.md' | 'verify.log' | 'events.jsonl',
  offset = 0,
): string | undefined {
  const file = path.join(candidateDir(comparisonId, candidateId), name);
  if (!existsSync(file)) {
    return undefined;
  }
  const text = readFileSync(file, 'utf8');
  return offset ? text.slice(offset) : text;
}

export function candidateFileSize(comparisonId: string, candidateId: string, name: string): number {
  const file = path.join(candidateDir(comparisonId, candidateId), name);
  return existsSync(file) ? statSync(file).size : 0;
}

/** Append-only log of everything that happened to one candidate; written as it happens so a crash loses nothing. */
export class EventLog {
  private readonly file: string;
  private size = 0;

  constructor(comparisonId: string, candidateId: string) {
    const dir = candidateDir(comparisonId, candidateId);
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'events.jsonl');
  }

  write(type: string, data: Record<string, unknown> = {}): void {
    // A runaway log must not fill the disk: after 20 MB only the important events are kept.
    if (this.size > 20 * 1024 * 1024 && !['status', 'usage', 'error', 'phase'].includes(type)) {
      return;
    }
    const line = `${JSON.stringify({ t: Date.now(), type, ...data })}\n`;
    this.size += line.length;
    try {
      appendFileSync(this.file, mask(line));
    } catch {
      // The log is best effort; the run goes on.
    }
  }
}
