/**
 * Core domain types. These are the contracts the whole engine hangs off.
 * Kept dependency-free so every layer can import them.
 */

export type ObservationType =
  | 'EMAIL'
  | 'USERNAME'
  | 'PHONE'
  | 'DOMAIN'
  | 'IP'
  | 'PERSON_NAME'
  | 'PROFILE_URL'
  | 'BREACH'
  | 'CERT'
  | 'DNS_RECORD'
  | 'AVATAR'
  | 'ORG';

export const OBSERVATION_TYPES: readonly ObservationType[] = [
  'EMAIL',
  'USERNAME',
  'PHONE',
  'DOMAIN',
  'IP',
  'PERSON_NAME',
  'PROFILE_URL',
  'BREACH',
  'CERT',
  'DNS_RECORD',
  'AVATAR',
  'ORG',
];

export type SelectorType = 'email' | 'username' | 'phone' | 'domain' | 'name';
export type ScanProfile = 'passive' | 'active';
export type InvestigationStatus = 'queued' | 'running' | 'complete' | 'error';

/** Entity types — the resolved real-world things (graph nodes). */
export type EntityType =
  | 'PERSON'
  | 'EMAIL'
  | 'USERNAME'
  | 'PHONE'
  | 'DOMAIN'
  | 'IP'
  | 'PROFILE'
  | 'ORG'
  | 'BREACH'
  | 'CERT';

export type EdgeRelation =
  | 'RESOLVES_TO'
  | 'OWNS'
  | 'LINKED_TO'
  | 'MEMBER_OF'
  | 'HOSTED_ON'
  | 'EXPOSED_IN'
  | 'HAS_RECORD';

export interface Investigation {
  id: string;
  selector_type: SelectorType;
  selector: string;
  purpose: string;
  operator_id: string;
  scan_profile: ScanProfile;
  status: InvestigationStatus;
  dossier_json: string | null;
  dossier_md: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface Entity {
  id: string;
  investigation_id: string;
  type: EntityType;
  canonical: string;
  attributes: Record<string, unknown>;
  confidence: number;
  first_seen: string;
  last_seen: string;
}

export interface Observation {
  id: string;
  investigation_id: string;
  entity_id: string | null;
  type: ObservationType;
  value: string | null;
  source_id: string;
  confidence: number;
  raw: unknown;
  derived_from: string | null;
  collected_at: string;
  /** Cascade depth at which this observation was produced (0 = seed). */
  depth: number;
}

/** What a source emits. The orchestrator persists it, links it, and cascades. */
export interface NewObservation {
  type: ObservationType;
  value: string;
  /** 0..1 — how confident the source is in this finding. */
  confidence?: number;
  /** Raw payload for provenance ("how do we know this?"). */
  raw?: unknown;
  /** The observation this was derived from (evidence chain). */
  derivedFrom?: string | null;
  /** Free-form attributes to fold onto the resolved entity. */
  entityAttributes?: Record<string, unknown>;
  /** Optional manual-review marker for low-confidence/uncertain hits. */
  manualReview?: boolean;
  /** Explicit edge relation from the triggering entity to this one. */
  relation?: EdgeRelation;
}

export interface Edge {
  id: string;
  investigation_id: string;
  src_entity_id: string;
  dst_entity_id: string;
  relation: EdgeRelation;
  source_id: string | null;
  confidence: number;
  first_seen: string;
}

export interface CorrelationResult {
  id: string;
  investigation_id: string;
  rule_id: string;
  headline: string;
  severity: string | null;
  created_at: string;
}

export interface AuditEntry {
  id: string;
  investigation_id: string | null;
  operator_id: string;
  action: string;
  detail: unknown;
  at: string;
}

/** Map a selector type to the observation type that seeds the cascade. */
export function seedObservationType(s: SelectorType): ObservationType {
  switch (s) {
    case 'email':
      return 'EMAIL';
    case 'username':
      return 'USERNAME';
    case 'phone':
      return 'PHONE';
    case 'domain':
      return 'DOMAIN';
    case 'name':
      return 'PERSON_NAME';
  }
}

/** Map an observation type to the entity type it resolves to. */
export function entityTypeForObservation(t: ObservationType): EntityType {
  switch (t) {
    case 'EMAIL':
      return 'EMAIL';
    case 'USERNAME':
      return 'USERNAME';
    case 'PHONE':
      return 'PHONE';
    case 'DOMAIN':
      return 'DOMAIN';
    case 'IP':
      return 'IP';
    case 'PERSON_NAME':
      return 'PERSON';
    case 'PROFILE_URL':
      return 'PROFILE';
    case 'ORG':
      return 'ORG';
    case 'BREACH':
      return 'BREACH';
    case 'CERT':
      return 'CERT';
    case 'DNS_RECORD':
      return 'DOMAIN';
    case 'AVATAR':
      return 'PROFILE';
  }
}
