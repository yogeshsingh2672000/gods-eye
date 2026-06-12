-- God's Eye core schema (§4 of the plan), SQLite dialect.
-- Differences from the Postgres reference: UUIDs are generated in app code,
-- JSONB columns are TEXT holding JSON, timestamps are ISO-8601 TEXT. The Db
-- port keeps this dialect-specific; a Postgres adapter is a drop-in later.

-- One row per investigation run.
CREATE TABLE IF NOT EXISTS investigations (
  id            TEXT PRIMARY KEY,
  selector_type TEXT NOT NULL,                 -- email|username|phone|domain|name
  selector      TEXT NOT NULL,
  purpose       TEXT NOT NULL,                 -- compliance: stated purpose, required
  operator_id   TEXT NOT NULL,
  scan_profile  TEXT NOT NULL DEFAULT 'passive', -- passive|active
  status        TEXT NOT NULL DEFAULT 'queued',  -- queued|running|complete|error
  dossier_json  TEXT,
  dossier_md    TEXT,
  error         TEXT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT
);

-- Resolved real-world things (the graph nodes).
CREATE TABLE IF NOT EXISTS entities (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  type             TEXT NOT NULL,              -- PERSON|EMAIL|USERNAME|PHONE|DOMAIN|...
  canonical        TEXT NOT NULL,
  attributes       TEXT NOT NULL DEFAULT '{}', -- JSON
  confidence       REAL NOT NULL DEFAULT 0.5,
  first_seen       TEXT NOT NULL,
  last_seen        TEXT NOT NULL,
  UNIQUE (investigation_id, type, canonical)
);

-- Append-only raw findings (provenance; never mutated).
CREATE TABLE IF NOT EXISTS observations (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  entity_id        TEXT REFERENCES entities(id) ON DELETE SET NULL,
  type             TEXT NOT NULL,              -- observation/data type
  value            TEXT,
  source_id        TEXT NOT NULL,              -- which source produced it
  confidence       REAL NOT NULL DEFAULT 0.5,
  raw              TEXT,                        -- JSON payload
  derived_from     TEXT REFERENCES observations(id) ON DELETE SET NULL, -- evidence chain
  depth            INTEGER NOT NULL DEFAULT 0,  -- cascade depth (0 = seed)
  collected_at     TEXT NOT NULL
);

-- Relationships between entities (the graph edges).
CREATE TABLE IF NOT EXISTS edges (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  src_entity_id    TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  dst_entity_id    TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation         TEXT NOT NULL,              -- RESOLVES_TO|OWNS|LINKED_TO|...
  source_id        TEXT,
  confidence       REAL NOT NULL DEFAULT 0.5,
  first_seen       TEXT NOT NULL,
  UNIQUE (investigation_id, src_entity_id, dst_entity_id, relation)
);

-- Post-collection analysis.
CREATE TABLE IF NOT EXISTS correlation_results (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  rule_id          TEXT NOT NULL,
  headline         TEXT NOT NULL,
  severity         TEXT,
  created_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS correlation_evidence (
  correlation_id TEXT NOT NULL REFERENCES correlation_results(id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
  PRIMARY KEY (correlation_id, observation_id)
);

-- Compliance: who searched whom, why (immutable audit trail).
CREATE TABLE IF NOT EXISTS audit_log (
  id               TEXT PRIMARY KEY,
  investigation_id TEXT,
  operator_id      TEXT NOT NULL,
  action           TEXT NOT NULL,
  detail           TEXT,                        -- JSON
  at               TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entities_inv ON entities(investigation_id);
CREATE INDEX IF NOT EXISTS idx_obs_inv ON observations(investigation_id);
CREATE INDEX IF NOT EXISTS idx_obs_entity ON observations(entity_id);
CREATE INDEX IF NOT EXISTS idx_obs_value ON observations(value);
CREATE INDEX IF NOT EXISTS idx_edges_inv ON edges(investigation_id);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_entity_id);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_entity_id);
CREATE INDEX IF NOT EXISTS idx_corr_inv ON correlation_results(investigation_id);
CREATE INDEX IF NOT EXISTS idx_audit_inv ON audit_log(investigation_id);
