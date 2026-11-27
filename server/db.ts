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

let db: DatabaseSync | undefined;

export function openDb(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function getDb(): DatabaseSync {
  if (!db) {
    throw new Error('Database not opened');
  }
  return db;
}

export function all<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: SQLInputValue[]): void {
  getDb().prepare(sql).run(...params);
}
