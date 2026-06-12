import pino, { type Logger } from 'pino';
import pretty from 'pino-pretty';
import { loadConfig } from '../config/env';

export type { Logger };

/**
 * Root logger. Structured logs go to STDERR so they never interleave with the
 * live investigation narration that the ConsolePresenter writes to STDOUT.
 * Dev uses pino-pretty as a *synchronous stream* (not a worker transport) so a
 * short-lived CLI flushes cleanly on exit. Prod emits JSON lines.
 */
export function createRootLogger(): Logger {
  const cfg = loadConfig();
  if (cfg.NODE_ENV === 'production') {
    return pino({ level: cfg.LOG_LEVEL }, pino.destination({ fd: 2 }));
  }
  return pino(
    { level: cfg.LOG_LEVEL },
    pretty({
      destination: 2,
      colorize: true,
      sync: true,
      translateTime: 'HH:MM:ss.l',
      ignore: 'pid,hostname',
    }),
  );
}

/** Child logger stamped with investigationId so every line is traceable. */
export function childFor(log: Logger, investigationId: string): Logger {
  return log.child({ investigationId });
}
