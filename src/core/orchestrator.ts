import type { Config } from '../config/env';
import type { Db } from '../db/port';
import type { Registry } from '../sources/registry';
import type { OsintSource, SourceContext } from '../sources/types';
import type { EventBus } from './eventbus';
import type { Fetcher } from './fetcher';
import { newId } from './ids';
import type { Logger } from './logger';
import { inferRelation, resolveEntity } from './resolver';
import type {
  Entity,
  NewObservation,
  Observation,
  ObservationType,
  ScanProfile,
} from './types';

export interface OrchestratorDeps {
  db: Db;
  bus: EventBus;
  log: Logger;
  registry: Registry;
  fetcher: Fetcher;
  config: Config;
  investigationId: string;
  scanProfile: ScanProfile;
  maxDepth: number;
  checkStop: () => boolean;
}

export interface SourceRunResult {
  source: string;
  status: 'ok' | 'error';
  count: number;
  error?: string;
}

/**
 * The deterministic collection engine. Seeds an observation, routes every new
 * observation to every source that `watches` its type, collects what those
 * sources emit, and cascades — bounded by maxDepth and per-run dedup. This is
 * the SpiderFoot model: fast, cheap, predictable, exhaustive, no LLM.
 */
export class Orchestrator {
  private readonly queue: Observation[] = [];
  /** Routing dedup: an entity (type|canonical) is routed to sources only once. */
  private readonly routed = new Set<string>();
  private readonly entityTypeCache = new Map<string, Entity>();

  constructor(private readonly deps: OrchestratorDeps) {}

  /** Create the seed observation + entity and mark it for routing. */
  seed(type: ObservationType, value: string): Observation {
    const obs = this.ingest({ type, value, confidence: 0.99 }, null, 'seed', 0);
    if (!obs) throw new Error('failed to seed investigation');
    return obs;
  }

  /**
   * Persist a finding: resolve its entity, store the observation (provenance),
   * link an edge from the triggering entity, announce it, and enqueue it for the
   * cascade if it is a newly-seen entity within the depth bound.
   */
  ingest(
    n: NewObservation,
    trigger: Observation | null,
    sourceId: string,
    depthOverride?: number,
    enqueue = true,
  ): Observation | null {
    const value = (n.value ?? '').trim();
    if (!value) return null;
    const { db, investigationId } = this.deps;
    const depth = depthOverride ?? (trigger ? trigger.depth + 1 : 0);

    const attributes: Record<string, unknown> = { ...(n.entityAttributes ?? {}) };
    if (n.manualReview) attributes.manualReview = true;

    const { entity, entityType, canonical } = resolveEntity(
      db,
      investigationId,
      n.type,
      value,
      attributes,
      n.confidence ?? 0.5,
    );
    this.entityTypeCache.set(entity.id, entity);

    const observation = db.insertObservation({
      id: newId(),
      investigationId,
      entityId: entity.id,
      type: n.type,
      value,
      sourceId,
      confidence: n.confidence ?? 0.5,
      raw: n.raw ?? null,
      derivedFrom: trigger?.id ?? null,
      depth,
    });

    // Edge from the triggering entity to this one (skip self-edges).
    if (trigger?.entity_id && trigger.entity_id !== entity.id) {
      const fromType = this.entityType(trigger.entity_id);
      const relation = n.relation ?? inferRelation(fromType, entityType);
      db.insertEdge({
        id: newId(),
        investigationId,
        srcEntityId: trigger.entity_id,
        dstEntityId: entity.id,
        relation,
        sourceId,
        confidence: n.confidence ?? 0.5,
      });
    }

    this.deps.bus.emit({
      type: 'observation.found',
      investigationId,
      source: sourceId,
      field: n.type,
      value,
      confidence: n.confidence ?? 0.5,
      manualReview: n.manualReview,
      ts: Date.now(),
    });

    // Dedup routing: a given entity is only handed to sources once.
    const routingKey = `${entityType}|${canonical}`;
    if (!this.routed.has(routingKey)) {
      this.routed.add(routingKey);
      if (enqueue && depth < this.deps.maxDepth) this.queue.push(observation);
    }
    return observation;
  }

  private entityType(entityId: string): Entity['type'] {
    const cached = this.entityTypeCache.get(entityId);
    if (cached) return cached.type;
    const e = this.deps.db.getEntityById(entityId);
    if (e) {
      this.entityTypeCache.set(entityId, e);
      return e.type;
    }
    return 'PERSON';
  }

  /** Drain the work queue with a bounded worker pool. */
  async run(): Promise<void> {
    const concurrency = this.deps.config.QUEUE_CONCURRENCY;
    await new Promise<void>((resolve) => {
      let active = 0;
      const pump = (): void => {
        if (this.deps.checkStop()) {
          if (active === 0) resolve();
          return;
        }
        while (active < concurrency && this.queue.length > 0) {
          const obs = this.queue.shift()!;
          active++;
          void this.routeObservation(obs).finally(() => {
            active--;
            pump();
          });
        }
        if (active === 0 && this.queue.length === 0) resolve();
      };
      pump();
    });
  }

  private async routeObservation(obs: Observation): Promise<void> {
    if (obs.depth >= this.deps.maxDepth) return;
    const sources = this.deps.registry.sourcesFor(obs.type, this.deps.scanProfile);
    await Promise.allSettled(sources.map((s) => this.runSource(s, obs)));
  }

  /** Run one source against one observation. Failures are isolated. */
  async runSource(source: OsintSource, trigger: Observation): Promise<SourceRunResult> {
    const { bus, investigationId } = this.deps;
    if (this.deps.checkStop()) return { source: source.meta.id, status: 'ok', count: 0 };

    bus.emit({
      type: 'source.started',
      investigationId,
      source: source.meta.id,
      obsType: trigger.type,
      value: trigger.value ?? '',
      ts: Date.now(),
    });

    let count = 0;
    let status: 'ok' | 'error' = 'ok';
    let error: string | undefined;
    try {
      const ctx = this.makeContext(source, trigger, () => {
        count++;
      });
      await source.handle(trigger, ctx);
    } catch (e) {
      status = 'error';
      error = e instanceof Error ? e.message : String(e);
      this.deps.log.warn(
        { source: source.meta.id, err: error },
        'source failed (isolated — run continues)',
      );
    }

    bus.emit({
      type: 'source.finished',
      investigationId,
      source: source.meta.id,
      status,
      count,
      ...(error ? { error } : {}),
      ts: Date.now(),
    });
    return { source: source.meta.id, status, count, ...(error ? { error } : {}) };
  }

  private makeContext(
    source: OsintSource,
    trigger: Observation,
    onEmit: () => void,
  ): SourceContext {
    return {
      investigationId: this.deps.investigationId,
      scanProfile: this.deps.scanProfile,
      config: this.deps.config,
      trigger,
      db: this.deps.db,
      log: this.deps.log,
      bus: this.deps.bus,
      checkStop: this.deps.checkStop,
      fetch: this.deps.fetcher.forSource(source.meta.id, source.meta.rateLimit),
      emit: (o: NewObservation) => {
        onEmit();
        this.ingest(o, trigger, source.meta.id);
      },
    };
  }

  /** Expose fetcher metrics (cache hits / network calls) for assertions. */
  metrics(): Fetcher['metrics'] {
    return this.deps.fetcher.metrics;
  }
}
