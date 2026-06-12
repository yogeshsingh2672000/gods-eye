import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

import type { EventBus } from '../core/eventbus';
import { newId } from '../core/ids';
import type { Logger } from '../core/logger';
import type { Db } from '../db/port';

export interface CorrelationRule {
  id: string;
  headline: string;
  severity?: string;
  enabled?: boolean;
  params?: Record<string, string | number>;
  sql: string;
}

/**
 * Load correlation rules from YAML files. Rules are DATA, not code — dropping a
 * new file in correlation/rules changes the engine's output with no recompile.
 */
export function loadRules(dir = join(import.meta.dirname, 'rules')): CorrelationRule[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'));
  const rules: CorrelationRule[] = [];
  for (const f of files.sort()) {
    const raw = parseYaml(readFileSync(join(dir, f), 'utf8')) as CorrelationRule;
    if (!raw?.id || !raw?.sql || !raw?.headline) {
      throw new Error(`invalid correlation rule in ${f}: requires id, headline, sql`);
    }
    if (raw.enabled === false) continue;
    rules.push(raw);
  }
  return rules;
}

/**
 * Confidence aggregation: a value corroborated by N independent sources scores
 * higher than an otherwise-equal single-source value. This makes the dossier's
 * entity ranking reflect corroboration.
 */
export function aggregateConfidence(db: Db, investigationId: string): void {
  const rows = db.query<{ entity_id: string; sources: number; maxconf: number }>(
    `SELECT o.entity_id AS entity_id,
            COUNT(DISTINCT o.source_id) AS sources,
            MAX(o.confidence) AS maxconf
     FROM observations o
     WHERE o.investigation_id = :investigation_id AND o.entity_id IS NOT NULL
     GROUP BY o.entity_id`,
    { investigation_id: investigationId },
  );
  for (const r of rows) {
    const boosted = Math.min(0.99, r.maxconf + 0.08 * Math.max(0, r.sources - 1));
    db.updateEntity(r.entity_id, { confidence: boosted });
  }
}

interface RuleRow {
  evidence_ids?: string | null;
  severity?: string | null;
  [k: string]: unknown;
}

/** Run the full post-collection correlation pass. */
export function runCorrelations(
  db: Db,
  investigationId: string,
  bus: EventBus,
  log: Logger,
  rules: CorrelationRule[] = loadRules(),
): number {
  aggregateConfidence(db, investigationId);

  let fired = 0;
  for (const rule of rules) {
    const params: Record<string, unknown> = { investigation_id: investigationId, ...(rule.params ?? {}) };
    let rows: RuleRow[];
    try {
      rows = db.query<RuleRow>(rule.sql, params);
    } catch (e) {
      log.error(
        { rule: rule.id, err: e instanceof Error ? e.message : String(e) },
        'correlation rule failed to execute',
      );
      continue;
    }
    for (const row of rows) {
      const headline = renderTemplate(rule.headline, row);
      const severity = (row.severity as string) ?? rule.severity ?? null;
      const correlation = db.insertCorrelation({
        id: newId(),
        investigationId,
        ruleId: rule.id,
        headline,
        severity,
      });
      const evidence = String(row.evidence_ids ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const obsId of evidence) {
        db.linkCorrelationEvidence(correlation.id, obsId);
      }
      bus.emit({
        type: 'correlation.found',
        investigationId,
        ruleId: rule.id,
        headline,
        ...(severity ? { severity } : {}),
        ts: Date.now(),
      });
      fired++;
    }
  }
  log.info({ investigationId, fired, rules: rules.length }, 'correlation pass complete');
  return fired;
}

function renderTemplate(tpl: string, row: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_m, key: string) => {
    const v = row[key];
    return v === undefined || v === null ? '' : String(v);
  });
}
