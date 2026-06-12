/**
 * Structured error taxonomy. Errors carry a category and a `retriable` flag so
 * the fetch layer / orchestrator can make principled decisions (retry vs fail).
 * Consistent with the fail-fast principle: errors are surfaced, never swallowed
 * into a silent default.
 */

export type ErrorCategory =
  | 'config'
  | 'input'
  | 'policy'
  | 'network'
  | 'timeout'
  | 'rate_limit'
  | 'http'
  | 'source'
  | 'llm'
  | 'db';

export class GodsEyeError extends Error {
  readonly category: ErrorCategory;
  readonly retriable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    category: ErrorCategory,
    message: string,
    opts: { retriable?: boolean; cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.category = category;
    this.retriable = opts.retriable ?? false;
    this.details = opts.details;
  }
}

export class ConfigError extends GodsEyeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('config', message, { retriable: false, details });
  }
}

export class InputError extends GodsEyeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('input', message, { retriable: false, details });
  }
}

/** Compliance / policy violation — always a hard fail, never retried. */
export class PolicyError extends GodsEyeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('policy', message, { retriable: false, details });
  }
}

export class NetworkError extends GodsEyeError {
  constructor(message: string, opts: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super('network', message, { retriable: true, ...opts });
  }
}

export class TimeoutError extends GodsEyeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('timeout', message, { retriable: true, details });
  }
}

export class RateLimitError extends GodsEyeError {
  readonly retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number, details?: Record<string, unknown>) {
    super('rate_limit', message, { retriable: true, details });
    this.retryAfterMs = retryAfterMs;
  }
}

export class HttpError extends GodsEyeError {
  readonly status: number;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    // 5xx and 429 are retriable; other 4xx are not.
    const retriable = status >= 500 || status === 429;
    super('http', message, { retriable, details: { status, ...details } });
    this.status = status;
  }
}

export class SourceError extends GodsEyeError {
  constructor(message: string, opts: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super('source', message, { retriable: false, ...opts });
  }
}

export class LlmError extends GodsEyeError {
  constructor(message: string, opts: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super('llm', message, { retriable: false, ...opts });
  }
}

export function isRetriable(err: unknown): boolean {
  return err instanceof GodsEyeError && err.retriable;
}

export function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
