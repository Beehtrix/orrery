import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_servers (name TEXT PRIMARY KEY, config TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
  meta TEXT NOT NULL, transcript TEXT NOT NULL, automation_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS runs_updated ON runs(updated_at DESC);
CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, config TEXT NOT NULL, last_run_at INTEGER, last_run_id TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, server TEXT NOT NULL, tool TEXT NOT NULL,
  source TEXT, args TEXT, ok INTEGER NOT NULL, duration_ms INTEGER, error TEXT);
CREATE INDEX IF NOT EXISTS tool_calls_ts ON tool_calls(ts DESC);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS monitoring_reports (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
  window_from TEXT NOT NULL, window_to TEXT NOT NULL, config TEXT NOT NULL, run_id TEXT, report TEXT, issues TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS monitoring_reports_created ON monitoring_reports(created_at DESC);
CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL,
  env TEXT NOT NULL, component TEXT NOT NULL, work_item_id INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS deployments_created ON deployments(created_at DESC);
CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS flows_created ON flows(created_at DESC);
CREATE TABLE IF NOT EXISTS e2e_tests (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, work_item_id INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS e2e_runs (
  id TEXT PRIMARY KEY, test_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS e2e_runs_test ON e2e_runs(test_id, created_at DESC);
CREATE INDEX IF NOT EXISTS e2e_runs_created ON e2e_runs(created_at DESC);
CREATE TABLE IF NOT EXISTS tracker_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board TEXT NOT NULL, remote TEXT NOT NULL, UNIQUE(board, remote));
`;

/**
 * Schema changes made after SCHEMA above was frozen (ALTER TABLE, new indexes...), in order. Each runs once; the database
 * keeps how many ran in PRAGMA user_version. Never edit or reorder an entry that was released: add a new one at the end.
 */
const MIGRATIONS: string[] = [
  // Model comparisons: one row per comparison and one per candidate, so each candidate saves its own metrics while the others run.
  `CREATE TABLE IF NOT EXISTS comparisons (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS comparisons_created ON comparisons(created_at DESC);
  CREATE TABLE IF NOT EXISTS comparison_candidates (
    id TEXT PRIMARY KEY, comparison_id TEXT NOT NULL, position INTEGER NOT NULL, updated_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS comparison_candidates_comparison ON comparison_candidates(comparison_id, position);`,
];

function migrate(database: DatabaseSync): void {
  const { user_version: done } = database.prepare('PRAGMA user_version').get() as { user_version: number };
  MIGRATIONS.forEach((sql, index) => {
    if (index < done) {
      return;
    }
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(sql);
      database.exec(`PRAGMA user_version = ${index + 1}`);
      database.exec('COMMIT');
    } catch (e) {
      database.exec('ROLLBACK');
      throw e;
    }
  });
}

const KEEP_AUDIT_DAYS = 90;

/** Drops what only grows: sessions that expired and audit rows older than three months. */
export function pruneOldRows(now = Date.now()): void {
  run('DELETE FROM sessions WHERE expires_at < ?', now);
  run('DELETE FROM tool_calls WHERE ts < ?', now - KEEP_AUDIT_DAYS * 86_400_000);
}

let db: DatabaseSync | undefined;

export function openDb(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  pruneOldRows();
  return db;
}

export function getDb(): DatabaseSync {
  if (!db) {
    throw new Error('Database not opened');
  }
  return db;
}

/** Runs the work in one transaction: everything it writes is kept, or nothing when it throws. */
export function transaction<T>(work: () => T): T {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (e) {
    database.exec('ROLLBACK');
    throw e;
  }
}

export function all<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return getDb()
    .prepare(sql)
    .all(...params) as T[];
}

export function one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return getDb()
    .prepare(sql)
    .get(...params) as T | undefined;
}

export function run(sql: string, ...params: SQLInputValue[]): void {
  getDb()
    .prepare(sql)
    .run(...params);
}
