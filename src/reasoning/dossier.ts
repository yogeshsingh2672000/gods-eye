import type { Db } from '../db/port';
import type {
  CorrelationResult,
  Edge,
  Entity,
  Investigation,
  Observation,
} from '../core/types';

export interface DossierFinding {
  observationId: string;
  entityId: string | null;
  type: string;
  value: string | null;
  confidence: number;
  source: string;
  collectedAt: string;
  derivedFrom: string | null;
  manualReview: boolean;
}

export interface DossierEntity {
  id: string;
  type: string;
  canonical: string;
  confidence: number;
  attributes: Record<string, unknown>;
  observationCount: number;
}

export interface DossierCorrelation {
  ruleId: string;
  headline: string;
  severity: string | null;
  evidence: string[];
}

export interface DossierStats {
  observations: number;
  entities: number;
  edges: number;
  durationMs: number;
  networkCalls?: number;
  cacheHits?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}

export interface Dossier {
  investigation: {
    id: string;
    selector: string;
    selectorType: string;
    purpose: string;
    operator: string;
    scanProfile: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  };
  summary: string;
  entities: DossierEntity[];
  findings: DossierFinding[];
  correlations: DossierCorrelation[];
  edges: { from: string; to: string; relation: string; confidence: number }[];
  timeline: { at: string; source: string; type: string; value: string | null }[];
  stats: DossierStats;
}

export interface BuildDossierExtras {
  summary?: string;
  durationMs: number;
  networkCalls?: number;
  cacheHits?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}

/**
 * Build the structured, fully-sourced dossier from the stored graph. Every
 * finding is a real observation carrying its `source_id` + `collected_at` +
 * derivation back-pointer — so 100% of the dossier is traceable regardless of
 * any LLM prose in `summary`.
 */
export function buildDossier(
  db: Db,
  investigation: Investigation,
  extras: BuildDossierExtras,
): Dossier {
  const entities = db.listEntities(investigation.id);
  const observations = db.listObservations(investigation.id);
  const edges = db.listEdges(investigation.id);
  const correlations = db.listCorrelations(investigation.id);

  const entityById = new Map<string, Entity>(entities.map((e) => [e.id, e]));
  const obsCount = new Map<string, number>();
  for (const o of observations) {
    if (o.entity_id) obsCount.set(o.entity_id, (obsCount.get(o.entity_id) ?? 0) + 1);
  }

  const dossierEntities: DossierEntity[] = entities
    .map((e) => ({
      id: e.id,
      type: e.type,
      canonical: e.canonical,
      confidence: e.confidence,
      attributes: e.attributes,
      observationCount: obsCount.get(e.id) ?? 0,
    }))
    .sort((a, b) => b.confidence - a.confidence);

  const findings: DossierFinding[] = observations.map((o) => ({
    observationId: o.id,
    entityId: o.entity_id,
    type: o.type,
    value: o.value,
    confidence: o.confidence,
    source: o.source_id,
    collectedAt: o.collected_at,
    derivedFrom: o.derived_from,
    manualReview: isManualReview(o, entityById),
  }));

  const dossierCorrelations: DossierCorrelation[] = correlations.map((c: CorrelationResult) => ({
    ruleId: c.rule_id,
    headline: c.headline,
    severity: c.severity,
    evidence: db.listCorrelationEvidence(c.id),
  }));

  const dossierEdges = edges.map((e: Edge) => ({
    from: entityById.get(e.src_entity_id)?.canonical ?? e.src_entity_id,
    to: entityById.get(e.dst_entity_id)?.canonical ?? e.dst_entity_id,
    relation: e.relation,
    confidence: e.confidence,
  }));

  const timeline = observations
    .map((o) => ({ at: o.collected_at, source: o.source_id, type: o.type, value: o.value }))
    .sort((a, b) => a.at.localeCompare(b.at));

  const summary =
    extras.summary ?? defaultSummary(investigation, dossierEntities, observations, dossierCorrelations);

  return {
    investigation: {
      id: investigation.id,
      selector: investigation.selector,
      selectorType: investigation.selector_type,
      purpose: investigation.purpose,
      operator: investigation.operator_id,
      scanProfile: investigation.scan_profile,
      status: investigation.status,
      startedAt: investigation.started_at,
      finishedAt: investigation.finished_at,
    },
    summary,
    entities: dossierEntities,
    findings,
    correlations: dossierCorrelations,
    edges: dossierEdges,
    timeline,
    stats: {
      observations: observations.length,
      entities: entities.length,
      edges: edges.length,
      durationMs: extras.durationMs,
      networkCalls: extras.networkCalls,
      cacheHits: extras.cacheHits,
      tokensIn: extras.tokensIn,
      tokensOut: extras.tokensOut,
      costUsd: extras.costUsd,
    },
  };
}

function isManualReview(o: Observation, entityById: Map<string, Entity>): boolean {
  if (o.confidence < 0.5) return true;
  const e = o.entity_id ? entityById.get(o.entity_id) : undefined;
  return e?.attributes?.manualReview === true;
}

function defaultSummary(
  inv: Investigation,
  entities: DossierEntity[],
  observations: Observation[],
  correlations: DossierCorrelation[],
): string {
  const byType = new Map<string, number>();
  for (const e of entities) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);
  const parts = [...byType.entries()].map(([t, n]) => `${n} ${t.toLowerCase()}${n === 1 ? '' : 's'}`);
  const sources = new Set(observations.map((o) => o.source_id));
  let s =
    `Investigation of ${inv.selector_type} "${inv.selector}" surfaced ` +
    `${entities.length} entit${entities.length === 1 ? 'y' : 'ies'} ` +
    `(${parts.join(', ')}) from ${observations.length} observations across ` +
    `${sources.size} source${sources.size === 1 ? '' : 's'}.`;
  if (correlations.length) {
    s += ` ${correlations.length} correlation rule${correlations.length === 1 ? '' : 's'} fired: ` +
      correlations.map((c) => c.headline).join('; ') + '.';
  }
  s += ' Findings flagged for manual review should not be treated as confirmed identity.';
  return s;
}

/** Render the dossier as Markdown with per-claim source attribution. */
export function dossierToMarkdown(d: Dossier): string {
  const lines: string[] = [];
  lines.push(`# God's Eye Dossier — ${d.investigation.selector}`);
  lines.push('');
  lines.push(
    `**Selector:** \`${d.investigation.selector}\` (${d.investigation.selectorType})  `,
  );
  lines.push(`**Purpose:** ${d.investigation.purpose}  `);
  lines.push(`**Operator:** ${d.investigation.operator}  `);
  lines.push(`**Scan profile:** ${d.investigation.scanProfile}  `);
  lines.push(
    `**Run:** ${d.investigation.startedAt} → ${d.investigation.finishedAt ?? '—'} (${d.investigation.status})  `,
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(d.summary);
  lines.push('');

  if (d.correlations.length) {
    lines.push('## Correlations');
    lines.push('');
    for (const c of d.correlations) {
      lines.push(
        `- **${c.headline}** _(rule: ${c.ruleId}${c.severity ? `, severity: ${c.severity}` : ''}, ${c.evidence.length} evidence)_`,
      );
    }
    lines.push('');
  }

  lines.push('## Entities');
  lines.push('');
  lines.push('| Type | Canonical | Confidence | Observations |');
  lines.push('|---|---|---:|---:|');
  for (const e of d.entities) {
    lines.push(
      `| ${e.type} | ${escapePipes(e.canonical)} | ${(e.confidence * 100).toFixed(0)}% | ${e.observationCount} |`,
    );
  }
  lines.push('');

  if (d.edges.length) {
    lines.push('## Relationships');
    lines.push('');
    for (const e of d.edges) {
      lines.push(`- ${escapePipes(e.from)} —[${e.relation}]→ ${escapePipes(e.to)}`);
    }
    lines.push('');
  }

  lines.push('## Findings (with provenance)');
  lines.push('');
  lines.push('Every finding below is a stored observation; the source and timestamp are how we know it.');
  lines.push('');
  lines.push('| Field | Value | Source | Confidence | Collected | Review |');
  lines.push('|---|---|---|---:|---|:--:|');
  for (const f of d.findings) {
    lines.push(
      `| ${f.type} | ${escapePipes(f.value ?? '')} | ${f.source} | ${(f.confidence * 100).toFixed(0)}% | ${f.collectedAt} | ${f.manualReview ? '⚑' : ''} |`,
    );
  }
  lines.push('');

  lines.push('## Run statistics');
  lines.push('');
  const s = d.stats;
  lines.push(`- Observations: ${s.observations}, Entities: ${s.entities}, Edges: ${s.edges}`);
  lines.push(`- Duration: ${s.durationMs} ms`);
  if (s.networkCalls !== undefined) lines.push(`- Network calls: ${s.networkCalls}, Cache hits: ${s.cacheHits ?? 0}`);
  if (s.tokensIn !== undefined) {
    lines.push(
      `- LLM tokens: ${s.tokensIn} in / ${s.tokensOut} out${s.costUsd !== undefined ? ` (~$${s.costUsd.toFixed(5)})` : ''}`,
    );
  }
  lines.push('');
  lines.push('---');
  lines.push(
    '_Disclaimer: open-source intelligence over public data. Findings flagged ⚑ are low-confidence and require manual verification. Not legal advice; verify lawful basis per the compliance checklist before any production use._',
  );
  return lines.join('\n');
}

function escapePipes(s: string): string {
  return s.replace(/\|/g, '\\|');
}
