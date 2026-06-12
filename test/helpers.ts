import pino from 'pino';
import { loadConfig, type Config } from '../src/config/env';
import { SimpleEventBus, type InvestigationEvent } from '../src/core/eventbus';
import { Fetcher } from '../src/core/fetcher';
import type { Logger } from '../src/core/logger';
import { Orchestrator } from '../src/core/orchestrator';
import type { ObservationType } from '../src/core/types';
import { SqliteDb } from '../src/db/sqlite';
import type { Db } from '../src/db/port';
import { Registry } from '../src/sources/registry';
import type { NewObservation, Observation } from '../src/core/types';
import type { OsintSource, SourceContext, SourceFlag } from '../src/sources/types';

export const silentLog: Logger = pino({ level: 'silent' });

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig(), QUEUE_CONCURRENCY: 4, ...overrides };
}

export function memDb(): Db {
  const db = new SqliteDb(':memory:');
  db.migrate();
  return db;
}

export function collectEvents(bus: SimpleEventBus): InvestigationEvent[] {
  const events: InvestigationEvent[] = [];
  bus.on((e) => events.push(e));
  return events;
}

/** A fake source whose handle() is supplied by the test. */
export function fakeSource(opts: {
  id: string;
  watches: ObservationType[];
  produces: ObservationType[];
  flags?: SourceFlag[];
  allowed?: boolean;
  handle: (trigger: Observation, ctx: SourceContext) => Promise<void>;
}): OsintSource {
  return {
    meta: {
      id: opts.id,
      name: opts.id,
      method: 'native',
      model: 'FREE_NOAUTH',
      flags: opts.flags ?? [],
      allowed: opts.allowed ?? true,
    },
    watches: opts.watches,
    produces: opts.produces,
    handle: opts.handle,
  };
}

/** A source that emits a fixed set of observations. */
export function emittingSource(
  id: string,
  watches: ObservationType[],
  emits: NewObservation[],
  flags: SourceFlag[] = [],
): OsintSource {
  return fakeSource({
    id,
    watches,
    produces: emits.map((e) => e.type),
    flags,
    handle: async (_t, ctx) => {
      for (const e of emits) ctx.emit(e);
    },
  });
}

export function makeOrchestrator(
  db: Db,
  bus: SimpleEventBus,
  sources: OsintSource[],
  opts: { scanProfile?: 'passive' | 'active'; maxDepth?: number } = {},
): { orchestrator: Orchestrator; investigationId: string } {
  const config = testConfig();
  const investigation = db.createInvestigation({
    id: 'test-inv',
    selector_type: 'email',
    selector: 'seed@example.com',
    purpose: 'test',
    operator_id: 'tester',
    scan_profile: opts.scanProfile ?? 'active',
    status: 'running',
  });
  const fetcher = new Fetcher(
    {
      userAgent: 'test',
      defaultTimeoutMs: 5000,
      defaultRetries: 0,
      robotsOverride: false,
      circuitThreshold: 5,
    },
    silentLog,
  );
  const orchestrator = new Orchestrator({
    db,
    bus,
    log: silentLog,
    registry: Registry.of(sources),
    fetcher,
    config,
    investigationId: investigation.id,
    scanProfile: opts.scanProfile ?? 'active',
    maxDepth: opts.maxDepth ?? 3,
    checkStop: () => false,
  });
  return { orchestrator, investigationId: investigation.id };
}
