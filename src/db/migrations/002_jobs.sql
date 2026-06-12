-- Durable job queue (Phase 5). The Postgres reference uses pg-boss; on SQLite
-- this table is the equivalent — investigation runs are persisted so they
-- survive a process restart (state lives here, not in memory). A second
-- migration also demonstrates the runner applying files in order, idempotently.

CREATE TABLE IF NOT EXISTS jobs (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  mode             TEXT NOT NULL DEFAULT 'agentic', -- deterministic|agentic
  status           TEXT NOT NULL DEFAULT 'pending', -- pending|running|done|failed
  attempts         INTEGER NOT NULL DEFAULT 0,
  error            TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
