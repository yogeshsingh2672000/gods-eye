import type { Config } from '../config/env';
import type { EventBus } from '../core/eventbus';
import type { CachedRateLimitedFetch } from '../core/fetcher';
import type { Logger } from '../core/logger';
import type { Db } from '../db/port';
import type { NewObservation, Observation, ObservationType, ScanProfile } from '../core/types';

export type SourceMethod = 'api' | 'native' | 'scrape' | 'shellout';
export type SourceModel = 'FREE_NOAUTH' | 'FREE_AUTH' | 'PAID';
export type SourceFlag = 'apikey' | 'slow' | 'active' | 'errorprone' | 'special_category';

export interface SourceMeta {
  id: string;
  name: string;
  method: SourceMethod;
  model: SourceModel;
  flags: SourceFlag[];
  /** Compliance gate. false ⇒ the source is never loaded and never called. */
  allowed: boolean;
  rateLimit?: { rps?: number; rpm?: number; concurrency?: number };
}

/**
 * Everything a source needs, injected. Sources never touch global fetch, the
 * DB driver, or the bus directly — they call `ctx.emit` to publish a finding,
 * which the orchestrator persists, resolves into the entity graph, cascades,
 * and announces on the bus.
 */
export interface SourceContext {
  investigationId: string;
  scanProfile: ScanProfile;
  config: Config;
  /** The observation that triggered this handler (also passed to handle()). */
  trigger: Observation;
  fetch: CachedRateLimitedFetch;
  db: Db;
  log: Logger;
  /** Publish a finding: persists + links + cascades + emits a bus event. */
  emit: (o: NewObservation) => void;
  bus: EventBus;
  /** Cooperative cancellation — sources should check this in long loops. */
  checkStop: () => boolean;
}

export interface OsintSource {
  meta: SourceMeta;
  /** Input observation types this source consumes (routing graph IN-edges). */
  watches: ObservationType[];
  /** Output observation types this source can emit (routing graph OUT-edges). */
  produces: ObservationType[];
  /** Optional one-time setup (e.g., load a data file, validate a key). */
  setup?(ctx: SetupContext): Promise<void>;
  handle(trigger: Observation, ctx: SourceContext): Promise<void>;
}

/** A reduced context for one-time setup, before any specific trigger exists. */
export interface SetupContext {
  config: Config;
  fetch: CachedRateLimitedFetch;
  log: Logger;
}
