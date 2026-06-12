import type { Config } from './config/env';
import { recordAudit } from './compliance/audit';
import { runCorrelations } from './correlation/engine';
import type { EventBus } from './core/eventbus';
import { messageOf } from './core/errors';
import { Fetcher } from './core/fetcher';
import { newId, nowIso } from './core/ids';
import { childFor, type Logger } from './core/logger';
import { Orchestrator } from './core/orchestrator';
import { fuzzyMergePass, selectorToObservationType } from './core/resolver';
import { validateSelector } from './core/selector';
import type { InvestigationStatus, ScanProfile, SelectorType } from './core/types';
import type { Db } from './db/port';
import { runAgenticPlanner } from './reasoning/bedrock';
import { buildDossier, dossierToMarkdown, type Dossier } from './reasoning/dossier';
import { Registry } from './sources/registry';

export type RunMode = 'deterministic' | 'agentic';

export interface RunInvestigationInput {
  selectorType: SelectorType;
  selector: string;
  purpose: string;
  operatorId: string;
  scanProfile?: ScanProfile;
  mode?: RunMode;
  maxDepth?: number;
  correlate?: boolean;
  /** Reuse an existing investigation row (durable queue path). */
  investigationId?: string;
}

export interface RunDeps {
  db: Db;
  bus: EventBus;
  log: Logger;
  config: Config;
}

export interface RunResult {
  investigationId: string;
  status: InvestigationStatus;
  dossier?: Dossier;
}

/**
 * Run one investigation end-to-end: deterministic cascade (always), optional
 * agentic planner (Bedrock, fail-fast), post-collection fuzzy merge +
 * correlation, then a fully-sourced dossier. Errors set status=error and are
 * re-thrown — there is no silent fallback.
 */
export async function runInvestigation(
  input: RunInvestigationInput,
  deps: RunDeps,
): Promise<RunResult> {
  const { db, bus, config } = deps;
  const selector = validateSelector(input.selectorType, input.selector);
  const scanProfile: ScanProfile = input.scanProfile ?? config.SCAN_PROFILE;
  const mode: RunMode = input.mode ?? 'deterministic';
  const maxDepth = input.maxDepth ?? config.MAX_DEPTH;

  db.migrate(); // idempotent — ensures schema exists

  const investigation = input.investigationId
    ? mustGet(db, input.investigationId)
    : db.createInvestigation({
        id: newId(),
        selector_type: input.selectorType,
        selector,
        purpose: input.purpose,
        operator_id: input.operatorId,
        scan_profile: scanProfile,
        status: 'running',
      });
  const investigationId = investigation.id;
  if (input.investigationId) db.setInvestigationStatus(investigationId, 'running');

  const log = childFor(deps.log, investigationId);
  const startedMs = Date.now();
  // Cooperative cancellation seam — always-false today; an API stop endpoint or
  // signal handler can flip this in a future iteration without engine changes.
  const checkStop = (): boolean => false;

  bus.emit({
    type: 'investigation.started',
    investigationId,
    selector,
    selectorType: input.selectorType,
    ts: Date.now(),
  });

  try {
    const registry = Registry.build(config, log);
    const fetcher = new Fetcher(
      {
        userAgent: config.HTTP_USER_AGENT,
        defaultTimeoutMs: config.HTTP_TIMEOUT_MS,
        defaultRetries: config.HTTP_RETRIES,
        robotsOverride: config.ROBOTS_OVERRIDE,
        circuitThreshold: config.CIRCUIT_THRESHOLD,
      },
      log,
    );

    // One-time source setup; a failing setup disables only that source.
    for (const source of [...registry.enabled]) {
      if (!source.setup) continue;
      try {
        await source.setup({
          config,
          fetch: fetcher.forSource(source.meta.id, source.meta.rateLimit),
          log,
        });
      } catch (e) {
        log.warn({ source: source.meta.id, err: messageOf(e) }, 'source setup failed — disabling');
        bus.emit({
          type: 'error',
          investigationId,
          scope: `setup:${source.meta.id}`,
          message: messageOf(e),
          ts: Date.now(),
        });
        registry.disable(source.meta.id);
      }
    }

    recordAudit(db, {
      investigationId,
      operatorId: input.operatorId,
      action: 'investigation.start',
      detail: {
        selectorType: input.selectorType,
        selector,
        purpose: input.purpose,
        scanProfile,
        mode,
        maxDepth,
        sources: registry.enabled.map((s) => s.meta.id),
      },
    });

    const orchestrator = new Orchestrator({
      db,
      bus,
      log,
      registry,
      fetcher,
      config,
      investigationId,
      scanProfile,
      maxDepth,
      checkStop,
    });

    const seed = orchestrator.seed(selectorToObservationType(input.selectorType), selector);

    // Phase 1: deterministic cascade (also the breadth pass for hybrid mode).
    await orchestrator.run();

    // Phase 2: agentic planner (fail-fast if Bedrock unavailable).
    let summary: string | undefined;
    let tokensIn: number | undefined;
    let tokensOut: number | undefined;
    let costUsd: number | undefined;
    if (mode === 'agentic') {
      const res = await runAgenticPlanner({
        config,
        bus,
        log,
        investigationId,
        registry,
        orchestrator,
        db,
        seed,
        checkStop,
      });
      summary = res.summary;
      tokensIn = res.usage.inputTokens;
      tokensOut = res.usage.outputTokens;
      costUsd = res.costUsd;
    }

    // Phase 3: post-collection fuzzy merge + correlation.
    if (input.correlate !== false) {
      fuzzyMergePass(db, investigationId, log);
      runCorrelations(db, investigationId, bus, log);
    }

    // Dossier (fully sourced from the graph; summary is the LLM prose if any).
    const finishedAt = nowIso();
    const current = mustGet(db, investigationId);
    const dossier = buildDossier(
      db,
      { ...current, finished_at: finishedAt, status: 'complete' },
      {
        summary,
        durationMs: Date.now() - startedMs,
        networkCalls: fetcher.metrics.networkCalls,
        cacheHits: fetcher.metrics.cacheHits,
        tokensIn,
        tokensOut,
        costUsd,
      },
    );
    db.setDossier(investigationId, JSON.stringify(dossier, null, 2), dossierToMarkdown(dossier));
    db.setInvestigationStatus(investigationId, 'complete', { finishedAt });

    recordAudit(db, {
      investigationId,
      operatorId: input.operatorId,
      action: 'investigation.finish',
      detail: {
        status: 'complete',
        observations: dossier.stats.observations,
        entities: dossier.stats.entities,
        correlations: dossier.correlations.length,
        networkCalls: fetcher.metrics.networkCalls,
        cacheHits: fetcher.metrics.cacheHits,
      },
    });

    bus.emit({ type: 'investigation.finished', investigationId, status: 'complete', ts: Date.now() });
    return { investigationId, status: 'complete', dossier };
  } catch (e) {
    const message = messageOf(e);
    db.setInvestigationStatus(investigationId, 'error', { finishedAt: nowIso(), error: message });
    recordAudit(db, {
      investigationId,
      operatorId: input.operatorId,
      action: 'investigation.error',
      detail: { error: message },
    });
    bus.emit({ type: 'error', investigationId, scope: 'engine', message, ts: Date.now() });
    bus.emit({ type: 'investigation.finished', investigationId, status: 'error', ts: Date.now() });
    throw e;
  }
}

function mustGet(db: Db, id: string) {
  const inv = db.getInvestigation(id);
  if (!inv) throw new Error(`investigation ${id} not found`);
  return inv;
}
