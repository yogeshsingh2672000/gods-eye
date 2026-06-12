import { createHash } from 'node:crypto';

export function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export function sha256hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Full-jitter exponential backoff (AWS Builders' Library): the wait for attempt
 * `n` (0-based) is a uniform random in [0, min(cap, base * 2^n)]. Jitter
 * decorrelates retries so a thundering herd doesn't re-collide.
 */
export function fullJitterBackoffMs(attempt: number, baseMs = 300, capMs = 15_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.floor(Math.random() * exp);
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** Parse a Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}
