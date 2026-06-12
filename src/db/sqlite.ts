import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

import { nowIso } from '../core/ids';
import { GodsEyeError } from '../core/errors';
import type {
  AuditEntry,
  CorrelationResult,
  Edge,
  Entity,
  EntityType,
  Investigation,
  InvestigationStatus,
  Observation,
} from '../core/types';
import type {
  Db,
  GraphPath,
  Job,
  NewAuditArgs,
  NewCorrelationArgs,
  NewEdgeArgs,
  NewInvestigationRow,
  NewObservationRow,
  UpsertEntityArgs,
} from './port';

type Raw = Database.Database;

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s == null) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export class SqliteDb implements Db {
  private readonly db: Raw;

  constructor(filename: string) {
    if (filename !== ':memory:') {
      const dir = dirname(filename);
      if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
  }

  migrate(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS _migrations (
         version TEXT PRIMARY KEY,
         applied_at TEXT NOT NULL
       );`,
    );
    const applied = new Set(
      this.db.prepare(`SELECT version FROM _migrations`).all().map((r: any) => r.version as string),
    );
    const dir = join(import.meta.dirname, 'migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const insert = this.db.prepare(
      `INSERT INTO _migrations (version, applied_at) VALUES (@version, @at)`,
    );
    for (const file of files) {
      if (applied.has(file)) continue; // idempotent: already applied
      const sql = readFileSync(join(dir, file), 'utf8');
      const tx = this.db.transaction(() => {
        this.db.exec(sql);
        insert.run({ version: file, at: nowIso() });
      });
      tx();
    }
  }

  close(): void {
    this.db.close();
  }

  query<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): T[] {
    const stmt = this.db.prepare(sql);
    return (params ? stmt.all(params) : stmt.all()) as T[];
  }

  // ─── investigations ────────────────────────────────────────────────────────
  createInvestigation(row: NewInvestigationRow): Investigation {
    const at = nowIso();
    this.db
      .prepare(
        `INSERT INTO investigations
           (id, selector_type, selector, purpose, operator_id, scan_profile, status, started_at)
         VALUES (@id, @selector_type, @selector, @purpose, @operator_id, @scan_profile, @status, @started_at)`,
      )
      .run({
        id: row.id,
        selector_type: row.selector_type,
        selector: row.selector,
        purpose: row.purpose,
        operator_id: row.operator_id,
        scan_profile: row.scan_profile,
        status: row.status ?? 'queued',
        started_at: at,
      });
    const out = this.getInvestigation(row.id);
    if (!out) throw new GodsEyeError('db', 'failed to read back investigation');
    return out;
  }

  getInvestigation(id: string): Investigation | undefined {
    const r = this.db.prepare(`SELECT * FROM investigations WHERE id = ?`).get(id) as
      | Investigation
      | undefined;
    return r;
  }

  listInvestigations(limit = 100): Investigation[] {
    return this.db
      .prepare(`SELECT * FROM investigations ORDER BY started_at DESC LIMIT ?`)
      .all(limit) as Investigation[];
  }

  setInvestigationStatus(
    id: string,
    status: InvestigationStatus,
    opts: { finishedAt?: string; error?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE investigations
           SET status = @status,
               finished_at = COALESCE(@finished_at, finished_at),
               error = @error
         WHERE id = @id`,
      )
      .run({
        id,
        status,
        finished_at: opts.finishedAt ?? null,
        error: opts.error ?? null,
      });
  }

  setDossier(id: string, dossierJson: string, dossierMd: string): void {
    this.db
      .prepare(`UPDATE investigations SET dossier_json = @j, dossier_md = @m WHERE id = @id`)
      .run({ id, j: dossierJson, m: dossierMd });
  }

  // ─── entities ──────────────────────────────────────────────────────────────
  private mapEntity(r: any): Entity {
    return {
      id: r.id,
      investigation_id: r.investigation_id,
      type: r.type,
      canonical: r.canonical,
      attributes: parseJson<Record<string, unknown>>(r.attributes, {}),
      confidence: r.confidence,
      first_seen: r.first_seen,
      last_seen: r.last_seen,
    };
  }

  upsertEntity(args: UpsertEntityArgs): Entity {
    const tx = this.db.transaction((): Entity => {
      const existing = this.getEntity(args.investigationId, args.type, args.canonical);
      const at = nowIso();
      if (existing) {
        const mergedAttrs = { ...existing.attributes, ...(args.attributes ?? {}) };
        const conf = Math.max(existing.confidence, args.confidence ?? existing.confidence);
        this.db
          .prepare(
            `UPDATE entities SET attributes = @a, confidence = @c, last_seen = @t WHERE id = @id`,
          )
          .run({ id: existing.id, a: JSON.stringify(mergedAttrs), c: conf, t: at });
        return { ...existing, attributes: mergedAttrs, confidence: conf, last_seen: at };
      }
      this.db
        .prepare(
          `INSERT INTO entities
             (id, investigation_id, type, canonical, attributes, confidence, first_seen, last_seen)
           VALUES (@id, @inv, @type, @canonical, @a, @c, @t, @t)`,
        )
        .run({
          id: args.id,
          inv: args.investigationId,
          type: args.type,
          canonical: args.canonical,
          a: JSON.stringify(args.attributes ?? {}),
          c: args.confidence ?? 0.5,
          t: at,
        });
      return {
        id: args.id,
        investigation_id: args.investigationId,
        type: args.type,
        canonical: args.canonical,
        attributes: args.attributes ?? {},
        confidence: args.confidence ?? 0.5,
        first_seen: at,
        last_seen: at,
      };
    });
    return tx();
  }

  getEntity(investigationId: string, type: EntityType, canonical: string): Entity | undefined {
    const r = this.db
      .prepare(
        `SELECT * FROM entities WHERE investigation_id = ? AND type = ? AND canonical = ?`,
      )
      .get(investigationId, type, canonical);
    return r ? this.mapEntity(r) : undefined;
  }

  getEntityById(id: string): Entity | undefined {
    const r = this.db.prepare(`SELECT * FROM entities WHERE id = ?`).get(id);
    return r ? this.mapEntity(r) : undefined;
  }

  listEntities(investigationId: string): Entity[] {
    return this.db
      .prepare(`SELECT * FROM entities WHERE investigation_id = ? ORDER BY first_seen ASC`)
      .all(investigationId)
      .map((r) => this.mapEntity(r));
  }

  updateEntity(
    id: string,
    patch: {
      attributes?: Record<string, unknown>;
      confidence?: number;
      canonical?: string;
      lastSeen?: string;
    },
  ): void {
    const cur = this.getEntityById(id);
    if (!cur) return;
    const attrs = patch.attributes ? { ...cur.attributes, ...patch.attributes } : cur.attributes;
    this.db
      .prepare(
        `UPDATE entities
           SET attributes = @a, confidence = @c, canonical = @canonical, last_seen = @t
         WHERE id = @id`,
      )
      .run({
        id,
        a: JSON.stringify(attrs),
        c: patch.confidence ?? cur.confidence,
        canonical: patch.canonical ?? cur.canonical,
        t: patch.lastSeen ?? nowIso(),
      });
  }

  reassignObservations(fromEntityId: string, toEntityId: string): void {
    this.db
      .prepare(`UPDATE observations SET entity_id = @to WHERE entity_id = @from`)
      .run({ to: toEntityId, from: fromEntityId });
  }

  deleteEntity(id: string): void {
    this.db.prepare(`DELETE FROM entities WHERE id = ?`).run(id);
  }

  // ─── observations ────────────────────────────────────────────────────────
  private mapObservation(r: any): Observation {
    return {
      id: r.id,
      investigation_id: r.investigation_id,
      entity_id: r.entity_id,
      type: r.type,
      value: r.value,
      source_id: r.source_id,
      confidence: r.confidence,
      raw: parseJson<unknown>(r.raw, null),
      derived_from: r.derived_from,
      depth: r.depth,
      collected_at: r.collected_at,
    };
  }

  insertObservation(row: NewObservationRow): Observation {
    return this.insertObservations([row])[0]!;
  }

  insertObservations(rows: NewObservationRow[]): Observation[] {
    const at = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO observations
         (id, investigation_id, entity_id, type, value, source_id, confidence, raw, derived_from, depth, collected_at)
       VALUES (@id, @inv, @entity, @type, @value, @source, @conf, @raw, @derived, @depth, @at)`,
    );
    const out: Observation[] = [];
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        stmt.run({
          id: row.id,
          inv: row.investigationId,
          entity: row.entityId,
          type: row.type,
          value: row.value,
          source: row.sourceId,
          conf: row.confidence,
          raw: row.raw == null ? null : JSON.stringify(row.raw),
          derived: row.derivedFrom,
          depth: row.depth,
          at,
        });
        out.push({
          id: row.id,
          investigation_id: row.investigationId,
          entity_id: row.entityId,
          type: row.type,
          value: row.value,
          source_id: row.sourceId,
          confidence: row.confidence,
          raw: row.raw,
          derived_from: row.derivedFrom,
          depth: row.depth,
          collected_at: at,
        });
      }
    });
    tx();
    return out;
  }

  listObservations(investigationId: string): Observation[] {
    return this.db
      .prepare(`SELECT * FROM observations WHERE investigation_id = ? ORDER BY collected_at ASC`)
      .all(investigationId)
      .map((r) => this.mapObservation(r));
  }

  listObservationsByEntity(entityId: string): Observation[] {
    return this.db
      .prepare(`SELECT * FROM observations WHERE entity_id = ? ORDER BY collected_at ASC`)
      .all(entityId)
      .map((r) => this.mapObservation(r));
  }

  getObservation(id: string): Observation | undefined {
    const r = this.db.prepare(`SELECT * FROM observations WHERE id = ?`).get(id);
    return r ? this.mapObservation(r) : undefined;
  }

  countObservations(investigationId: string): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM observations WHERE investigation_id = ?`)
      .get(investigationId) as { n: number };
    return r.n;
  }

  // ─── edges ────────────────────────────────────────────────────────────────
  insertEdge(args: NewEdgeArgs): Edge {
    const at = nowIso();
    this.db
      .prepare(
        `INSERT INTO edges
           (id, investigation_id, src_entity_id, dst_entity_id, relation, source_id, confidence, first_seen)
         VALUES (@id, @inv, @src, @dst, @relation, @source, @conf, @at)
         ON CONFLICT (investigation_id, src_entity_id, dst_entity_id, relation)
         DO UPDATE SET confidence = MAX(confidence, excluded.confidence)`,
      )
      .run({
        id: args.id,
        inv: args.investigationId,
        src: args.srcEntityId,
        dst: args.dstEntityId,
        relation: args.relation,
        source: args.sourceId,
        conf: args.confidence,
        at,
      });
    const r = this.db
      .prepare(
        `SELECT * FROM edges WHERE investigation_id = ? AND src_entity_id = ? AND dst_entity_id = ? AND relation = ?`,
      )
      .get(args.investigationId, args.srcEntityId, args.dstEntityId, args.relation) as Edge;
    return r;
  }

  listEdges(investigationId: string): Edge[] {
    return this.db
      .prepare(`SELECT * FROM edges WHERE investigation_id = ? ORDER BY first_seen ASC`)
      .all(investigationId) as Edge[];
  }

  findPath(
    investigationId: string,
    srcEntityId: string,
    dstEntityId: string,
    maxHops: number,
  ): GraphPath | null {
    if (srcEntityId === dstEntityId) {
      return { entityIds: [srcEntityId], relations: [], hops: 0 };
    }
    // Walk the undirected edge graph with a recursive CTE; the instr() guard on
    // the accumulated path prevents revisiting a node (cycle-safe). Node ids are
    // wrapped in '>' delimiters so instr() matches whole ids, not substrings.
    const cte = `
      WITH RECURSIVE walk(node, path, rels, depth) AS (
        SELECT @src, '>' || @src || '>', '', 0
        UNION ALL
        SELECT
          CASE WHEN e.src_entity_id = w.node THEN e.dst_entity_id ELSE e.src_entity_id END,
          w.path ||
            (CASE WHEN e.src_entity_id = w.node THEN e.dst_entity_id ELSE e.src_entity_id END) || '>',
          CASE WHEN w.rels = '' THEN e.relation ELSE w.rels || '>' || e.relation END,
          w.depth + 1
        FROM walk w
        JOIN edges e
          ON e.investigation_id = @inv
         AND (e.src_entity_id = w.node OR e.dst_entity_id = w.node)
        WHERE w.depth < @maxHops
          AND instr(
                w.path,
                '>' || (CASE WHEN e.src_entity_id = w.node THEN e.dst_entity_id ELSE e.src_entity_id END) || '>'
              ) = 0
      )
      SELECT path, rels, depth FROM walk WHERE node = @dst ORDER BY depth ASC LIMIT 1;`;
    const row = this.db
      .prepare(cte)
      .get({ src: srcEntityId, dst: dstEntityId, inv: investigationId, maxHops }) as
      | { path: string; rels: string; depth: number }
      | undefined;
    if (!row) return null;
    const entityIds = row.path.split('>').filter(Boolean);
    const relations = row.rels ? row.rels.split('>') : [];
    return { entityIds, relations, hops: row.depth };
  }

  // ─── correlation ───────────────────────────────────────────────────────────
  insertCorrelation(args: NewCorrelationArgs): CorrelationResult {
    const at = nowIso();
    this.db
      .prepare(
        `INSERT INTO correlation_results (id, investigation_id, rule_id, headline, severity, created_at)
         VALUES (@id, @inv, @rule, @headline, @severity, @at)`,
      )
      .run({
        id: args.id,
        inv: args.investigationId,
        rule: args.ruleId,
        headline: args.headline,
        severity: args.severity,
        at,
      });
    return {
      id: args.id,
      investigation_id: args.investigationId,
      rule_id: args.ruleId,
      headline: args.headline,
      severity: args.severity,
      created_at: at,
    };
  }

  linkCorrelationEvidence(correlationId: string, observationId: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO correlation_evidence (correlation_id, observation_id) VALUES (?, ?)`,
      )
      .run(correlationId, observationId);
  }

  listCorrelations(investigationId: string): CorrelationResult[] {
    return this.db
      .prepare(`SELECT * FROM correlation_results WHERE investigation_id = ? ORDER BY created_at ASC`)
      .all(investigationId) as CorrelationResult[];
  }

  listCorrelationEvidence(correlationId: string): string[] {
    return this.db
      .prepare(`SELECT observation_id FROM correlation_evidence WHERE correlation_id = ?`)
      .all(correlationId)
      .map((r: any) => r.observation_id as string);
  }

  // ─── audit ────────────────────────────────────────────────────────────────
  insertAudit(args: NewAuditArgs): AuditEntry {
    const at = nowIso();
    const id = args.id;
    this.db
      .prepare(
        `INSERT INTO audit_log (id, investigation_id, operator_id, action, detail, at)
         VALUES (@id, @inv, @op, @action, @detail, @at)`,
      )
      .run({
        id,
        inv: args.investigationId,
        op: args.operatorId,
        action: args.action,
        detail: args.detail == null ? null : JSON.stringify(args.detail),
        at,
      });
    return {
      id,
      investigation_id: args.investigationId,
      operator_id: args.operatorId,
      action: args.action,
      detail: args.detail,
      at,
    };
  }

  listAudit(investigationId: string): AuditEntry[] {
    return this.db
      .prepare(`SELECT * FROM audit_log WHERE investigation_id = ? ORDER BY at ASC`)
      .all(investigationId)
      .map((r: any) => ({
        id: r.id,
        investigation_id: r.investigation_id,
        operator_id: r.operator_id,
        action: r.action,
        detail: parseJson<unknown>(r.detail, null),
        at: r.at,
      }));
  }

  // ─── retention / data-subject rights ───────────────────────────────────────
  purgeOlderThan(iso: string): { investigations: number } {
    // ON DELETE CASCADE removes child rows. Audit log is intentionally retained
    // longer-lived only via separate policy; here we purge by investigation age.
    const info = this.db
      .prepare(`DELETE FROM investigations WHERE finished_at IS NOT NULL AND finished_at < ?`)
      .run(iso);
    return { investigations: info.changes };
  }

  eraseSubject(selector: string): { investigations: number } {
    const norm = selector.trim().toLowerCase();
    const info = this.db
      .prepare(`DELETE FROM investigations WHERE lower(selector) = ?`)
      .run(norm);
    return { investigations: info.changes };
  }

  // ─── durable job queue ─────────────────────────────────────────────────────
  enqueueJob(args: { id: string; investigationId: string; mode: Job['mode'] }): Job {
    const at = nowIso();
    this.db
      .prepare(
        `INSERT INTO jobs (id, investigation_id, mode, status, attempts, created_at, updated_at)
         VALUES (@id, @inv, @mode, 'pending', 0, @at, @at)`,
      )
      .run({ id: args.id, inv: args.investigationId, mode: args.mode, at });
    return this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(args.id) as Job;
  }

  claimNextJob(): Job | undefined {
    const tx = this.db.transaction((): Job | undefined => {
      const row = this.db
        .prepare(`SELECT * FROM jobs WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`)
        .get() as Job | undefined;
      if (!row) return undefined;
      this.db
        .prepare(
          `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = @at WHERE id = @id`,
        )
        .run({ id: row.id, at: nowIso() });
      return { ...row, status: 'running', attempts: row.attempts + 1 };
    });
    return tx();
  }

  completeJob(id: string): void {
    this.db
      .prepare(`UPDATE jobs SET status = 'done', updated_at = @at WHERE id = @id`)
      .run({ id, at: nowIso() });
  }

  failJob(id: string, error: string): void {
    this.db
      .prepare(`UPDATE jobs SET status = 'failed', error = @e, updated_at = @at WHERE id = @id`)
      .run({ id, e: error, at: nowIso() });
  }

  resetStuckJobs(): number {
    const info = this.db
      .prepare(`UPDATE jobs SET status = 'pending', updated_at = @at WHERE status = 'running'`)
      .run({ at: nowIso() });
    return info.changes;
  }

  getJobByInvestigation(investigationId: string): Job | undefined {
    return this.db
      .prepare(`SELECT * FROM jobs WHERE investigation_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(investigationId) as Job | undefined;
  }

  listJobs(): Job[] {
    return this.db.prepare(`SELECT * FROM jobs ORDER BY created_at DESC`).all() as Job[];
  }
}
