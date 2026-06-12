import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CircuitBreaker } from '../src/core/circuit';
import { RateLimiter } from '../src/core/ratelimit';
import { parseRobots, pathAllowed } from '../src/core/robots';
import { canonicalFor } from '../src/core/resolver';
import { CacheStore } from '../src/core/cache';
import { fullJitterBackoffMs, parseRetryAfter } from '../src/core/util';

test('RateLimiter never exceeds the configured rps', async () => {
  const limiter = new RateLimiter({ rps: 2 }); // ≥500ms between starts
  const starts: number[] = [];
  await Promise.all(
    Array.from({ length: 4 }, () => limiter.run(async () => starts.push(Date.now()))),
  );
  starts.sort((a, b) => a - b);
  for (let i = 1; i < starts.length; i++) {
    const gap = starts[i]! - starts[i - 1]!;
    assert.ok(gap >= 450, `gap ${gap}ms should be ≥ ~500ms (rps=2)`);
  }
});

test('RateLimiter concurrency caps in-flight work', async () => {
  const limiter = new RateLimiter({ concurrency: 2 });
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      limiter.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
      }),
    ),
  );
  assert.ok(peak <= 2, `peak concurrency ${peak} should be ≤ 2`);
});

test('CircuitBreaker opens after threshold consecutive failures', () => {
  const cb = new CircuitBreaker(3);
  assert.equal(cb.canRequest(), true);
  cb.onFailure();
  cb.onFailure();
  assert.equal(cb.canRequest(), true);
  cb.onFailure(); // 3rd → open
  assert.equal(cb.isOpen, true);
  assert.equal(cb.canRequest(), false);
  cb.onSuccess();
  assert.equal(cb.canRequest(), true);
});

test('robots.txt parse + longest-match enforcement', () => {
  const txt = `User-agent: *\nDisallow: /private\nAllow: /private/public\n`;
  const rules = parseRobots(txt, 'godseye-osint-poc/0.1');
  assert.equal(pathAllowed(rules, '/private/secret'), false);
  assert.equal(pathAllowed(rules, '/private/public/page'), true);
  assert.equal(pathAllowed(rules, '/'), true);
});

test('robots.txt empty Disallow means allow all', () => {
  const rules = parseRobots('User-agent: *\nDisallow:\n', 'x');
  assert.equal(pathAllowed(rules, '/anything'), true);
});

test('canonicalization normalizes case and URL', () => {
  assert.equal(canonicalFor('EMAIL', '  John.Doe@X.com '), 'john.doe@x.com');
  assert.equal(canonicalFor('DOMAIN', 'https://WWW.Example.com/path'), 'example.com');
  assert.equal(canonicalFor('PROFILE_URL', 'https://GitHub.com/Foo/'), 'https://github.com/Foo');
});

test('CacheStore honors TTL', () => {
  const store = new CacheStore(`.cache/test-${Date.now()}`);
  const key = CacheStore.key('s', 'GET', 'http://x/y');
  const now = 1_000_000;
  store.set(key, { url: 'http://x/y', status: 200, headers: {}, text: 'hi', storedAt: now, expiresAt: now + 1000 });
  assert.equal(store.get(key, now + 500)?.text, 'hi');
  assert.equal(store.get(key, now + 2000), undefined); // expired
});

test('Retry-After parsing (seconds and date)', () => {
  assert.equal(parseRetryAfter('5', 0), 5000);
  assert.equal(parseRetryAfter(null, 0), null);
  assert.ok((parseRetryAfter(new Date(10_000).toUTCString(), 0) ?? 0) >= 0);
});

test('full-jitter backoff stays within the cap', () => {
  for (let i = 0; i < 20; i++) {
    const w = fullJitterBackoffMs(i, 300, 5000);
    assert.ok(w >= 0 && w <= 5000);
  }
});
