import { sleep } from './util';

export interface RateLimitSpec {
  rps?: number;
  rpm?: number;
  concurrency?: number;
}

/**
 * Per-source limiter combining a minimum start-interval (derived from the
 * stricter of rps/rpm) with a concurrency semaphore. The min-interval guarantees
 * the source can never exceed its configured rate: at most `rps` starts per
 * second, asserted in tests via event timestamps.
 */
export class RateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxConcurrency: number;
  private active = 0;
  private lastStartAt = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(spec: RateLimitSpec = {}) {
    const fromRps = spec.rps && spec.rps > 0 ? 1000 / spec.rps : 0;
    const fromRpm = spec.rpm && spec.rpm > 0 ? 60_000 / spec.rpm : 0;
    this.minIntervalMs = Math.max(fromRps, fromRpm);
    this.maxConcurrency = spec.concurrency && spec.concurrency > 0 ? spec.concurrency : Infinity;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    while (this.active >= this.maxConcurrency) {
      await new Promise<void>((res) => this.waiters.push(res));
    }
    this.active++;
    const now = Date.now();
    const earliest = this.lastStartAt === 0 ? now : this.lastStartAt + this.minIntervalMs;
    const startAt = Math.max(now, earliest);
    this.lastStartAt = startAt;
    const wait = startAt - now;
    if (wait > 0) await sleep(wait);
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}
