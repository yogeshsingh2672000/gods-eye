import { GodsEyeError } from './errors';

export class CircuitOpenError extends GodsEyeError {
  constructor(sourceId: string, failures: number) {
    super('source', `circuit open for "${sourceId}" after ${failures} consecutive failures`, {
      retriable: false,
      details: { sourceId, failures },
    });
  }
}

/**
 * Per-source circuit breaker. After `threshold` consecutive failures it opens;
 * while open, requests are rejected immediately instead of being retried
 * forever. Run-scoped breakers use an infinite cooldown so a flapping source is
 * short-circuited for the rest of the investigation.
 */
export class CircuitBreaker {
  private failures = 0;
  private opened = false;
  private openedAt = 0;

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = Infinity,
  ) {}

  canRequest(now = Date.now()): boolean {
    if (!this.opened) return true;
    if (this.cooldownMs !== Infinity && now - this.openedAt >= this.cooldownMs) {
      this.opened = false;
      this.failures = 0;
      return true;
    }
    return false;
  }

  onSuccess(): void {
    this.failures = 0;
    this.opened = false;
  }

  onFailure(now = Date.now()): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.opened = true;
      this.openedAt = now;
    }
  }

  get isOpen(): boolean {
    return this.opened;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }
}
