// SQLite storage (built-in node:sqlite, no external dependency).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  from_acct TEXT NOT NULL,
  to_acct TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  kind TEXT NOT NULL,
  memo TEXT,
  idem_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_from ON ledger_entries(from_acct);
CREATE INDEX IF NOT EXISTS idx_ledger_to ON ledger_entries(to_acct);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_idem ON ledger_entries(idem_key) WHERE idem_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_nonces (
  worker_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (worker_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_worker_nonces_expires ON worker_nonces(expires_at);

CREATE TABLE IF NOT EXISTS allowances (
  user_id TEXT NOT NULL,
  period TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period, kind)
);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  token_expires_at INTEGER,
  cpu_cores INTEGER NOT NULL,
  gpu_model TEXT,
  vram_mb INTEGER NOT NULL DEFAULT 0,
  ram_mb INTEGER NOT NULL DEFAULT 0,
  categories TEXT NOT NULL,
  max_cpu_pct INTEGER NOT NULL DEFAULT 50,
  max_concurrent INTEGER NOT NULL DEFAULT 1,
  bandwidth_kbps INTEGER NOT NULL DEFAULT 0,
  allow_on_battery INTEGER NOT NULL DEFAULT 0,
  owner_id TEXT,
  gpus TEXT,
  public_key TEXT,
  reliability REAL NOT NULL DEFAULT 0.8,
  units_done INTEGER NOT NULL DEFAULT 0,
  units_failed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'online',
  last_seen INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  requester TEXT NOT NULL,
  category TEXT NOT NULL,
  units INTEGER NOT NULL,
  replicas INTEGER NOT NULL,
  spec TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  hardware TEXT NOT NULL DEFAULT 'cpu',
  status TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  cost_per_unit INTEGER NOT NULL,
  reward_per_replica INTEGER NOT NULL,
  fee_per_unit INTEGER NOT NULL,
  quoted_cost INTEGER NOT NULL,
  escrow_acct TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  unit INTEGER NOT NULL,
  replica INTEGER NOT NULL,
  tiebreak INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL,
  worker_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  input TEXT NOT NULL,
  result TEXT,
  result_hash TEXT,
  error TEXT,
  lease_expires INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  reward INTEGER NOT NULL DEFAULT 0,
  deadline INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_job ON tasks(job_id, unit);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, worker_id);

CREATE TABLE IF NOT EXISTS verifications (
  job_id TEXT NOT NULL,
  unit INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  canonical_hash TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, unit)
);

CREATE TABLE IF NOT EXISTS provider_usage (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, day)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE TABLE IF NOT EXISTS agent_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  status TEXT NOT NULL,
  output TEXT,
  needs_approval INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile TEXT NOT NULL DEFAULT 'default',
  title TEXT,
  url TEXT NOT NULL,
  visited_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS metric_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  active_tasks INTEGER NOT NULL,
  capacity_slots INTEGER NOT NULL,
  utilization_pct REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metric_samples_created ON metric_samples(created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
`;

export function openDb(file = 'data/goldenweb.db') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Idempotent migration for databases created before owner_id existed.
  try { db.exec('ALTER TABLE workers ADD COLUMN owner_id TEXT;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE workers ADD COLUMN gpus TEXT;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE workers ADD COLUMN public_key TEXT;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE workers ADD COLUMN token_expires_at INTEGER;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE tasks ADD COLUMN deadline INTEGER;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE tasks ADD COLUMN input_hash TEXT;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE jobs ADD COLUMN spec_hash TEXT;'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE ledger_entries ADD COLUMN idem_key TEXT;'); } catch { /* column already exists */ }
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_idem ON ledger_entries(idem_key) WHERE idem_key IS NOT NULL;'); } catch { /* index already exists */ }
  return db;
}

// Run fn inside one SQLite write transaction. Do not call withTx inside withTx.
export function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}
