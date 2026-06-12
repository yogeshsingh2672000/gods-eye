import { newId } from './ids';
import { normalizeSelector } from './selector';
import type {
  EdgeRelation,
  Entity,
  EntityType,
  ObservationType,
  SelectorType,
} from './types';
import { entityTypeForObservation } from './types';
import type { Db } from '../db/port';
import type { Logger } from './logger';

/** Canonicalize an observation value into a stable entity key (resolution v1). */
export function canonicalFor(type: ObservationType, value: string): string {
  const v = value.trim();
  switch (type) {
    case 'EMAIL':
      return normalizeSelector('email', v);
    case 'USERNAME':
      return normalizeSelector('username', v);
    case 'DOMAIN':
      return normalizeSelector('domain', v);
    case 'PHONE':
      return normalizeSelector('phone', v);
    case 'PERSON_NAME':
      return normalizeSelector('name', v).toLowerCase();
    case 'PROFILE_URL':
    case 'AVATAR':
      return canonicalUrl(v);
    case 'IP':
      return v.toLowerCase();
    case 'ORG':
      return v.toLowerCase().replace(/\s+/g, ' ');
    default:
      return v;
  }
}

function canonicalUrl(u: string): string {
  try {
    const parsed = new URL(u);
    parsed.hostname = parsed.hostname.toLowerCase();
    let s = parsed.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return u.trim().toLowerCase();
  }
}

const RELATION_TABLE: Partial<Record<EntityType, Partial<Record<EntityType, EdgeRelation>>>> = {
  EMAIL: { PERSON: 'RESOLVES_TO', DOMAIN: 'LINKED_TO', BREACH: 'EXPOSED_IN', PROFILE: 'LINKED_TO', USERNAME: 'LINKED_TO' },
  USERNAME: { PROFILE: 'LINKED_TO', PERSON: 'RESOLVES_TO', ORG: 'MEMBER_OF', EMAIL: 'LINKED_TO' },
  DOMAIN: { IP: 'HOSTED_ON', DOMAIN: 'LINKED_TO', ORG: 'OWNS', PROFILE: 'HOSTED_ON' },
  PHONE: { PERSON: 'RESOLVES_TO', ORG: 'OWNS' },
  PERSON: { PROFILE: 'LINKED_TO', ORG: 'MEMBER_OF' },
};

export function inferRelation(from: EntityType, to: EntityType): EdgeRelation {
  return RELATION_TABLE[from]?.[to] ?? 'LINKED_TO';
}

export interface ResolveResult {
  entity: Entity;
  entityType: EntityType;
  canonical: string;
}

/** Resolve (and upsert) the entity for an observation value — resolution v1. */
export function resolveEntity(
  db: Db,
  investigationId: string,
  obsType: ObservationType,
  value: string,
  attributes: Record<string, unknown>,
  confidence: number,
): ResolveResult {
  const entityType = entityTypeForObservation(obsType);
  const canonical = canonicalFor(obsType, value);
  const entity = db.upsertEntity({
    id: newId(),
    investigationId,
    type: entityType,
    canonical,
    attributes,
    confidence,
  });
  return { entity, entityType, canonical };
}

// ─── Resolution v2: fuzzy merge (Phase 3) ────────────────────────────────────

export interface MergeReport {
  merged: { kept: string; absorbed: string; reason: string }[];
  conflicts: { entity: string; field: string; values: unknown[] }[];
}

/**
 * A stricter normalization used only to find *additional* merges beyond exact
 * canonical match: Gmail dot/plus-insensitivity, username separator stripping,
 * domain www-stripping. Conservative by design — we only merge within the same
 * entity type and record provenance + conflicts rather than silently overwrite.
 */
function fuzzyKey(type: EntityType, canonical: string): string {
  switch (type) {
    case 'EMAIL': {
      const at = canonical.indexOf('@');
      if (at < 0) return canonical;
      let local = canonical.slice(0, at);
      const domain = canonical.slice(at + 1);
      local = local.split('+')[0]!;
      if (domain === 'gmail.com' || domain === 'googlemail.com') {
        local = local.replace(/\./g, '');
        return `${local}@gmail.com`;
      }
      return `${local}@${domain}`;
    }
    case 'USERNAME':
      return canonical.replace(/[._-]/g, '');
    case 'DOMAIN':
      return canonical.replace(/^www\./, '');
    case 'PERSON':
      return canonical.replace(/\s+/g, ' ').trim();
    default:
      return canonical;
  }
}

export function fuzzyMergePass(db: Db, investigationId: string, log: Logger): MergeReport {
  const report: MergeReport = { merged: [], conflicts: [] };
  const entities = db.listEntities(investigationId);
  const groups = new Map<string, Entity[]>();
  for (const e of entities) {
    const key = `${e.type}::${fuzzyKey(e.type, e.canonical)}`;
    const g = groups.get(key) ?? [];
    g.push(e);
    groups.set(key, g);
  }

  for (const [, group] of groups) {
    if (group.length < 2) continue;
    // Keep the highest-confidence entity; absorb the rest.
    group.sort((a, b) => b.confidence - a.confidence || a.first_seen.localeCompare(b.first_seen));
    const keep = group[0]!;
    const mergedAttrs: Record<string, unknown> = { ...keep.attributes };
    const provenance: string[] = [keep.canonical];

    for (const other of group.slice(1)) {
      for (const [k, v] of Object.entries(other.attributes)) {
        if (k in mergedAttrs && JSON.stringify(mergedAttrs[k]) !== JSON.stringify(v)) {
          report.conflicts.push({ entity: keep.id, field: k, values: [mergedAttrs[k], v] });
          // Keep the existing value; record the conflict rather than overwrite.
        } else {
          mergedAttrs[k] = v;
        }
      }
      provenance.push(other.canonical);
      db.reassignObservations(other.id, keep.id);
      db.deleteEntity(other.id);
      report.merged.push({ kept: keep.canonical, absorbed: other.canonical, reason: 'fuzzy-key' });
    }

    mergedAttrs.mergedFrom = provenance;
    db.updateEntity(keep.id, {
      attributes: mergedAttrs,
      confidence: Math.min(1, keep.confidence + 0.05 * (group.length - 1)),
    });
  }

  if (report.merged.length) {
    log.info(
      { investigationId, merged: report.merged.length, conflicts: report.conflicts.length },
      'fuzzy entity-merge pass complete',
    );
  }
  return report;
}

/** Map a selector type to the observation type that seeds the cascade. */
export function selectorToObservationType(s: SelectorType): ObservationType {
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
