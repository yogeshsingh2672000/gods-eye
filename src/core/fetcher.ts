import { CacheStore } from './cache';
import { CircuitBreaker, CircuitOpenError } from './circuit';
import {
  HttpError,
  NetworkError,
  PolicyError,
  RateLimitError,
  TimeoutError,
  messageOf,
} from './errors';
import type { Logger } from './logger';
import { RateLimiter, type RateLimitSpec } from './ratelimit';
import { parseRobots, pathAllowed } from './robots';
import { fullJitterBackoffMs, parseRetryAfter, sleep } from './util';

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** >0 enables caching for this request with the given TTL. 0/undefined = no cache. */
  cacheTtlMs?: number;
  /** Enforce robots.txt for this (scrape-type) request. */
  respectRobots?: boolean;
  /** Max retries on retriable failures (network/timeout/429/5xx). */
  retries?: number;
}

export interface FetchResult {
  url: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  fromCache: boolean;
}

export type CachedRateLimitedFetch = (url: string, opts?: FetchOptions) => Promise<FetchResult>;

export interface FetcherMetrics {
  networkCalls: number;
  cacheHits: number;
  perSource: Record<string, { network: number; cache: number }>;
}

interface FetcherConfig {
  userAgent: string;
  defaultTimeoutMs: number;
  defaultRetries: number;
  robotsOverride: boolean;
  circuitThreshold: number;
}

/**
 * The shared fetch layer. Sources never call global `fetch` — they receive a
 * per-source bound fetcher from here that enforces rate limits, caching,
 * robots.txt, circuit-breaking, and retry/backoff. One instance per
 * investigation run, so rate limiters and breakers are run-scoped.
 */
export class Fetcher {
  private readonly cache: CacheStore;
  private readonly limiters = new Map<string, RateLimiter>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly robotsCache = new Map<string, ReturnType<typeof parseRobots>>();
  readonly metrics: FetcherMetrics = { networkCalls: 0, cacheHits: 0, perSource: {} };

  constructor(
    private readonly cfg: FetcherConfig,
    private readonly log: Logger,
    cache?: CacheStore,
  ) {
    this.cache = cache ?? new CacheStore();
  }

  private bucket(sourceId: string): { network: number; cache: number } {
    let b = this.metrics.perSource[sourceId];
    if (!b) {
      b = { network: 0, cache: 0 };
      this.metrics.perSource[sourceId] = b;
    }
    return b;
  }

  forSource(sourceId: string, rateLimit?: RateLimitSpec): CachedRateLimitedFetch {
    if (!this.limiters.has(sourceId)) {
      this.limiters.set(sourceId, new RateLimiter(rateLimit ?? {}));
      this.breakers.set(sourceId, new CircuitBreaker(this.cfg.circuitThreshold));
    }
    const limiter = this.limiters.get(sourceId)!;
    const breaker = this.breakers.get(sourceId)!;

    return async (url: string, opts: FetchOptions = {}): Promise<FetchResult> => {
      const method = (opts.method ?? 'GET').toUpperCase();
      const sb = this.bucket(sourceId);

      if (!breaker.canRequest()) {
        throw new CircuitOpenError(sourceId, breaker.consecutiveFailures);
      }

      // 1) cache (no network on hit)
      const cacheable = (opts.cacheTtlMs ?? 0) > 0 && method === 'GET';
      const key = CacheStore.key(sourceId, method, url, opts.body);
      if (cacheable) {
        const hit = this.cache.get(key);
        if (hit) {
          this.metrics.cacheHits++;
          sb.cache++;
          return {
            url: hit.url,
            status: hit.status,
            ok: hit.status >= 200 && hit.status < 400,
            headers: hit.headers,
            text: hit.text,
            fromCache: true,
          };
        }
      }

      // 2) robots (scrape-type requests only)
      if (opts.respectRobots) {
        const allowed = await this.robotsAllows(sourceId, url);
        if (!allowed) {
          if (this.cfg.robotsOverride) {
            this.log.warn({ url, sourceId }, 'robots.txt disallow OVERRIDDEN by config');
          } else {
            throw new PolicyError(`robots.txt disallows ${url}`, { sourceId, url });
          }
        }
      }

      // 3) rate-limited fetch with retry/backoff
      const retries = opts.retries ?? this.cfg.defaultRetries;
      const result = await limiter.run(() => this.fetchWithRetry(sourceId, url, method, opts, retries, breaker, sb));

      // 4) cache the successful response
      if (cacheable && result.status >= 200 && result.status < 400) {
        const now = Date.now();
        this.cache.set(key, {
          url: result.url,
          status: result.status,
          headers: result.headers,
          text: result.text,
          storedAt: now,
          expiresAt: now + (opts.cacheTtlMs ?? 0),
        });
      }
      return result;
    };
  }

  private async fetchWithRetry(
    sourceId: string,
    url: string,
    method: string,
    opts: FetchOptions,
    retries: number,
    breaker: CircuitBreaker,
    sb: { network: number; cache: number },
  ): Promise<FetchResult> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.doFetch(url, method, opts, sb);
        // 429 / 5xx are retriable — wait and try again, else surface a real error.
        if (res.status === 429 || res.status >= 500) {
          if (attempt < retries) {
            const ra = parseRetryAfter(res.headers['retry-after'], Date.now());
            const wait = ra ?? fullJitterBackoffMs(attempt);
            this.log.debug({ sourceId, url, status: res.status, wait, attempt }, 'retriable status; backing off');
            await sleep(wait);
            continue;
          }
          breaker.onFailure();
          if (res.status === 429) {
            throw new RateLimitError(`429 from ${url} after ${retries} retries`, undefined, {
              sourceId,
              url,
            });
          }
          throw new HttpError(res.status, `${res.status} from ${url} after ${retries} retries`, {
            sourceId,
            url,
          });
        }
        // Any other response (2xx/3xx/4xx) — source is reachable.
        breaker.onSuccess();
        return res;
      } catch (err) {
        lastErr = err;
        const retriable =
          err instanceof NetworkError || err instanceof TimeoutError;
        if (retriable && attempt < retries) {
          const wait = fullJitterBackoffMs(attempt);
          this.log.debug({ sourceId, url, err: messageOf(err), wait, attempt }, 'retriable error; backing off');
          await sleep(wait);
          continue;
        }
        breaker.onFailure();
        throw err;
      }
    }
    breaker.onFailure();
    throw lastErr ?? new NetworkError(`fetch failed: ${url}`);
  }

  private async doFetch(
    url: string,
    method: string,
    opts: FetchOptions,
    sb: { network: number; cache: number },
  ): Promise<FetchResult> {
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? this.cfg.defaultTimeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    this.metrics.networkCalls++;
    sb.network++;
    try {
      const res = await fetch(url, {
        method,
        headers: { 'user-agent': this.cfg.userAgent, ...(opts.headers ?? {}) },
        body: opts.body,
        signal: controller.signal,
        redirect: 'follow',
      });
      const text = await res.text();
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      return {
        url: res.url || url,
        status: res.status,
        ok: res.ok,
        headers,
        text,
        fromCache: false,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new TimeoutError(`timeout after ${timeoutMs}ms: ${url}`, { url });
      }
      throw new NetworkError(`network error: ${messageOf(err)}`, { cause: err, details: { url } });
    } finally {
      clearTimeout(timer);
    }
  }

  private async robotsAllows(sourceId: string, url: string): Promise<boolean> {
    let origin: string;
    let path: string;
    try {
      const u = new URL(url);
      origin = u.origin;
      path = u.pathname + u.search;
    } catch {
      return true; // unparseable URL — let the fetch itself fail naturally
    }
    let rules = this.robotsCache.get(origin);
    if (!rules) {
      rules = await this.fetchRobots(origin);
      this.robotsCache.set(origin, rules);
    }
    return pathAllowed(rules, path);
  }

  private async fetchRobots(origin: string): Promise<ReturnType<typeof parseRobots>> {
    const robotsUrl = `${origin}/robots.txt`;
    const key = CacheStore.key('_robots', 'GET', robotsUrl);
    const cached = this.cache.get(key);
    if (cached) return parseRobots(cached.text, this.cfg.userAgent);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      this.metrics.networkCalls++;
      const res = await fetch(robotsUrl, {
        headers: { 'user-agent': this.cfg.userAgent },
        signal: controller.signal,
      });
      const text = res.ok ? await res.text() : '';
      const now = Date.now();
      this.cache.set(key, {
        url: robotsUrl,
        status: res.status,
        headers: {},
        text,
        storedAt: now,
        expiresAt: now + 3_600_000, // robots cached 1h
      });
      return parseRobots(text, this.cfg.userAgent);
    } catch {
      // No robots reachable → permissive (standard interpretation: allow).
      return { allow: [], disallow: [] };
    } finally {
      clearTimeout(timer);
    }
  }
}
