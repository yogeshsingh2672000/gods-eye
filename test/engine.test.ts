import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { evaluateSourcePolicy } from '../src/config/policy';
import { PolicyError } from '../src/core/errors';
import { CacheStore } from '../src/core/cache';
import { SimpleEventBus } from '../src/core/eventbus';
import { Fetcher } from '../src/core/fetcher';
import { newId } from '../src/core/ids';
import { runCorrelations } from '../src/correlation/engine';
import { eraseSubject, purgeExpired } from '../src/compliance/retention';
import {
  collectEvents,
  emittingSource,
  fakeSource,
  makeOrchestrator,
  memDb,
  silentLog,
} from './helpers';

test('type-routing cascade: email → domain → ip without being asked', async () => {
  const db = memDb();
  const bus = new SimpleEventBus();
  const events = collectEvents(bus);
  const a = emittingSource('a', ['EMAIL'], [{ type: 'DOMAIN', value: 'x.com', confidence: 0.9 }]);
  const b = emittingSource('b', ['DOMAIN'], [{ type: 'IP', value: '1.2.3.4', confidence: 0.9 }]);
  const { orchestrator } = makeOrchestrator(db, bus, [a, b]);

  orchestrator.seed('EMAIL', 'seed@example.com');
  await orchestrator.run();

  const types = db.listEntities('test-inv').map((e) => e.type);
  assert.ok(types.includes('DOMAIN'), 'domain entity created');
  assert.ok(types.includes('IP'), 'ip entity created via cascade');
  assert.ok(
    events.some((e) => e.type === 'source.started' && e.source === 'b'),
    'source b ran automatically (cascade)',
  );
});

test('dedup: same value from two sources → one entity, two observations', async () => {
  const db = memDb();
  const bus = new SimpleEventBus();
  const a = emittingSource('a', ['EMAIL'], [{ type: 'USERNAME', value: 'bob', confidence: 0.7 }]);
  const c = emittingSource('c', ['EMAIL'], [{ type: 'USERNAME', value: 'bob', confidence: 0.6 }]);
  const { orchestrator } = makeOrchestrator(db, bus, [a, c]);

  orchestrator.seed('EMAIL', 'seed@example.com');
  await orchestrator.run();

  const usernames = db.listEntities('test-inv').filter((e) => e.type === 'USERNAME');
  const obs = db.listObservations('test-inv').filter((o) => o.type === 'USERNAME');
  assert.equal(usernames.length, 1, 'one USERNAME entity');
  assert.equal(obs.length, 2, 'two USERNAME observations (provenance from both paths)');
});

test('isolation: a throwing source is marked error and does not abort the run', async () => {
  const db = memDb();
  const bus = new SimpleEventBus();
  const events = collectEvents(bus);
  const bad = fakeSource({
    id: 'bad',
    watches: ['EMAIL'],
    produces: [],
    handle: async () => {
      throw new Error('boom');
    },
  });
  const good = emittingSource('good', ['EMAIL'], [{ type: 'USERNAME', value: 'ok', confidence: 0.8 }]);
  const { orchestrator } = makeOrchestrator(db, bus, [bad, good]);

  orchestrator.seed('EMAIL', 'seed@example.com');
  await orchestrator.run();

  assert.ok(
    events.some((e) => e.type === 'source.finished' && e.source === 'bad' && e.status === 'error'),
    'bad source emits source.finished status=error',
  );
  assert.equal(db.listObservations('test-inv').filter((o) => o.type === 'USERNAME').length, 1);
});

test('passive profile skips active-flagged sources', async () => {
  const act = emittingSource('act', ['DOMAIN'], [{ type: 'IP', value: '9.9.9.9', confidence: 0.9 }], ['active']);

  const dbP = memDb();
  const busP = new SimpleEventBus();
  const p = makeOrchestrator(dbP, busP, [act], { scanProfile: 'passive' });
  p.orchestrator.seed('DOMAIN', 'x.com');
  await p.orchestrator.run();
  assert.equal(dbP.listEntities('test-inv').filter((e) => e.type === 'IP').length, 0, 'no active calls in passive');

  const dbA = memDb();
  const busA = new SimpleEventBus();
  const a = makeOrchestrator(dbA, busA, [act], { scanProfile: 'active' });
  a.orchestrator.seed('DOMAIN', 'x.com');
  await a.orchestrator.run();
  assert.equal(dbA.listEntities('test-inv').filter((e) => e.type === 'IP').length, 1, 'active runs it');
});

test('policy gate: prohibited source hard-fails; allowed=false is skipped', () => {
  const prohibited = fakeSource({ id: 'dehashed', watches: ['EMAIL'], produces: [], handle: async () => {} });
  assert.throws(() => evaluateSourcePolicy(prohibited), PolicyError);

  const disallowed = fakeSource({
    id: 'x',
    watches: ['EMAIL'],
    produces: [],
    allowed: false,
    handle: async () => {},
  });
  assert.equal(evaluateSourcePolicy(disallowed).allowed, false);
});

test('fetch cache: re-request within TTL makes zero new network calls', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response('ok', { status: 200 });
  }) as typeof globalThis.fetch;
  try {
    const cache = new CacheStore(join(tmpdir(), `godseye-test-${newId()}`));
    const fetcher = new Fetcher(
      { userAgent: 't', defaultTimeoutMs: 2000, defaultRetries: 0, robotsOverride: false, circuitThreshold: 5 },
      silentLog,
      cache,
    );
    const f = fetcher.forSource('s', {});
    const r1 = await f('http://example.test/a', { cacheTtlMs: 60_000 });
    const r2 = await f('http://example.test/a', { cacheTtlMs: 60_000 });
    assert.equal(r1.fromCache, false);
    assert.equal(r2.fromCache, true);
    assert.equal(calls, 1, 'only one real network call');
    assert.equal(fetcher.metrics.networkCalls, 1);
    assert.equal(fetcher.metrics.cacheHits, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('graph: recursive-CTE path links two entities through a shared hop', () => {
  const db = memDb();
  db.createInvestigation({
    id: 'g',
    selector_type: 'username',
    selector: 'u',
    purpose: 't',
    operator_id: 'o',
    scan_profile: 'active',
    status: 'running',
  });
  const a = db.upsertEntity({ id: newId(), investigationId: 'g', type: 'USERNAME', canonical: 'a' });
  const b = db.upsertEntity({ id: newId(), investigationId: 'g', type: 'DOMAIN', canonical: 'b' });
  const c = db.upsertEntity({ id: newId(), investigationId: 'g', type: 'IP', canonical: 'c' });
  const d = db.upsertEntity({ id: newId(), investigationId: 'g', type: 'EMAIL', canonical: 'd' });
  db.insertEdge({ id: newId(), investigationId: 'g', srcEntityId: a.id, dstEntityId: b.id, relation: 'LINKED_TO', sourceId: null, confidence: 0.9 });
  db.insertEdge({ id: newId(), investigationId: 'g', srcEntityId: b.id, dstEntityId: c.id, relation: 'HOSTED_ON', sourceId: null, confidence: 0.9 });

  const path = db.findPath('g', a.id, c.id, 5);
  assert.ok(path, 'path found');
  assert.equal(path!.hops, 2);
  assert.deepEqual(path!.entityIds, [a.id, b.id, c.id]);
  assert.equal(db.findPath('g', a.id, d.id, 5), null, 'no path to disconnected node');
});

test('correlation: breach-count and multi-source rules fire with linked evidence', () => {
  const db = memDb();
  const bus = new SimpleEventBus();
  db.createInvestigation({
    id: 'c',
    selector_type: 'email',
    selector: 'a@b.com',
    purpose: 't',
    operator_id: 'o',
    scan_profile: 'active',
    status: 'running',
  });
  // 3 distinct breaches → breach-count (threshold 3) fires
  for (const name of ['Adobe', 'LinkedIn', 'Dropbox']) {
    const e = db.upsertEntity({ id: newId(), investigationId: 'c', type: 'BREACH', canonical: name });
    db.insertObservation({
      id: newId(), investigationId: 'c', entityId: e.id, type: 'BREACH', value: name,
      sourceId: 'hibp', confidence: 0.9, raw: { DataClasses: ['Passwords'] }, derivedFrom: null, depth: 1,
    });
  }
  // one entity corroborated by 2 sources → multi-source rule fires
  const u = db.upsertEntity({ id: newId(), investigationId: 'c', type: 'USERNAME', canonical: 'shared' });
  db.insertObservation({ id: newId(), investigationId: 'c', entityId: u.id, type: 'USERNAME', value: 'shared', sourceId: 'github', confidence: 0.7, raw: null, derivedFrom: null, depth: 1 });
  db.insertObservation({ id: newId(), investigationId: 'c', entityId: u.id, type: 'USERNAME', value: 'shared', sourceId: 'gravatar', confidence: 0.6, raw: null, derivedFrom: null, depth: 1 });

  const fired = runCorrelations(db, 'c', bus, silentLog);
  const results = db.listCorrelations('c');
  assert.ok(fired >= 2, 'at least breach-count + multi-source fired');
  const breach = results.find((r) => r.rule_id === 'breach-count');
  assert.ok(breach, 'breach-count rule fired');
  assert.equal(db.listCorrelationEvidence(breach!.id).length, 3, 'breach-count linked to 3 observations');
  assert.ok(results.some((r) => r.rule_id === 'multi-source-corroboration'), 'multi-source rule fired');
  assert.ok(results.some((r) => r.rule_id === 'sensitive-breach-data'), 'password-class rule fired');
});

test('retention: purge by age and erase by subject', () => {
  const db = memDb();
  db.createInvestigation({ id: 'old', selector_type: 'email', selector: 'old@x.com', purpose: 't', operator_id: 'o', scan_profile: 'active', status: 'complete' });
  db.setInvestigationStatus('old', 'complete', { finishedAt: '2000-01-01T00:00:00.000Z' });
  const purged = purgeExpired(db, 30);
  assert.equal(purged.investigations, 1, 'old investigation purged');

  db.createInvestigation({ id: 'subj', selector_type: 'email', selector: 'Erase@Me.com', purpose: 't', operator_id: 'o', scan_profile: 'active', status: 'complete' });
  const erased = eraseSubject(db, 'erase@me.com');
  assert.equal(erased.investigations, 1, 'subject erased (case-insensitive)');
});
