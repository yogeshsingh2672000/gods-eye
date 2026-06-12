import type {
  AuditEntry,
  CorrelationResult,
  Edge,
  EdgeRelation,
  Entity,
  EntityType,
  Investigation,
  InvestigationStatus,
  Observation,
  ObservationType,
  ScanProfile,
  SelectorType,
} from '../core/types';

/**
 * The storage port. The whole engine depends on THIS interface, never on a
 * concrete driver — so swapping SQLite (POC) for Postgres (production) is a new
 * adapter, not an engine rewrite. Dialect-specific SQL (graph CTEs, JSON) lives
 * entirely inside an adapter.
 */

export interface NewInvestigationRow {
  id: string;
  selector_type: SelectorType;
  selector: string;
  purpose: string;
  operator_id: string;
  scan_profile: ScanProfile;
  status?: InvestigationStatus;
}

export interface UpsertEntityArgs {
  id: string;
  investigationId: string;
  type: EntityType;
  canonical: string;
  attributes?: Record<string, unknown>;
  confidence?: number;
}

export interface NewObservationRow {
  id: string;
  investigationId: string;
  entityId: string | null;
  type: ObservationType;
  value: string | null;
  sourceId: string;
  confidence: number;
  raw: unknown;
  derivedFrom: string | null;
  depth: number;
}

export interface NewEdgeArgs {
  id: string;
  investigationId: string;
  srcEntityId: string;
  dstEntityId: string;
  relation: EdgeRelation;
  sourceId: string | null;
  confidence: number;
}

export interface NewCorrelationArgs {
  id: string;
  investigationId: string;
  ruleId: string;
  headline: string;
  severity: string | null;
}

export interface NewAuditArgs {
  id: string;
  investigationId: string | null;
  operatorId: string;
  action: string;
  detail: unknown;
}

export type JobMode = 'deterministic' | 'agentic';
export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface Job {
  id: string;
  investigation_id: string;
  mode: JobMode;
  status: JobStatus;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface GraphPath {
  entityIds: string[];
  relations: string[];
  hops: number;
}

export interface Db {
  migrate(): void;
  close(): void;

  /**
   * Parameterized analytical SELECT, used to run correlation rules (which are
   * authored as data files we control). Read-only by contract.
   */
  query<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): T[];

  // --- investigations ---
  createInvestigation(row: NewInvestigationRow): Investigation;
  getInvestigation(id: string): Investigation | undefined;
  listInvestigations(limit?: number): Investigation[];
  setInvestigationStatus(
    id: string,
    status: InvestigationStatus,
    opts?: { finishedAt?: string; error?: string | null },
  ): void;
  setDossier(id: string, dossierJson: string, dossierMd: string): void;

  // --- entities ---
  upsertEntity(args: UpsertEntityArgs): Entity;
  getEntity(investigationId: string, type: EntityType, canonical: string): Entity | undefined;
  getEntityById(id: string): Entity | undefined;
  listEntities(investigationId: string): Entity[];
  updateEntity(
    id: string,
    patch: {
      attributes?: Record<string, unknown>;
      confidence?: number;
      canonical?: string;
      lastSeen?: string;
    },
  ): void;
  reassignObservations(fromEntityId: string, toEntityId: string): void;
  deleteEntity(id: string): void;

  // --- observations ---
  insertObservation(row: NewObservationRow): Observation;
  insertObservations(rows: NewObservationRow[]): Observation[];
  listObservations(investigationId: string): Observation[];
  listObservationsByEntity(entityId: string): Observation[];
  getObservation(id: string): Observation | undefined;
  countObservations(investigationId: string): number;

  // --- edges ---
  insertEdge(args: NewEdgeArgs): Edge;
  listEdges(investigationId: string): Edge[];
  /** Recursive-CTE path search between two entities (treats edges as undirected). */
  findPath(
    investigationId: string,
    srcEntityId: string,
    dstEntityId: string,
    maxHops: number,
  ): GraphPath | null;

  // --- correlation ---
  insertCorrelation(args: NewCorrelationArgs): CorrelationResult;
  linkCorrelationEvidence(correlationId: string, observationId: string): void;
  listCorrelations(investigationId: string): CorrelationResult[];
  listCorrelationEvidence(correlationId: string): string[];

  // --- audit ---
  insertAudit(args: NewAuditArgs): AuditEntry;
  listAudit(investigationId: string): AuditEntry[];

  // --- retention / data-subject rights ---
  purgeOlderThan(iso: string): { investigations: number };
  eraseSubject(selector: string): { investigations: number };

  // --- durable job queue (Phase 5) ---
  enqueueJob(args: { id: string; investigationId: string; mode: JobMode }): Job;
  claimNextJob(): Job | undefined;
  completeJob(id: string): void;
  failJob(id: string, error: string): void;
  /** On startup, requeue jobs left 'running' by a crash. Returns count reset. */
  resetStuckJobs(): number;
  getJobByInvestigation(investigationId: string): Job | undefined;
  listJobs(): Job[];
}
