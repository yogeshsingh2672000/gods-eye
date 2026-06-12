import type { InvestigationStatus } from './types';

/**
 * One typed event spine. The engine emits *domain* events and knows nothing
 * about consoles or browsers. The console presenter (now) and the SSE endpoint
 * (Phase 5) are just subscribers on the same bus — adding the frontend later is
 * additive, with no engine changes.
 */
export type InvestigationEvent =
  | {
      type: 'investigation.queued';
      investigationId: string;
      selector: string;
      ts: number;
    }
  | {
      type: 'investigation.started';
      investigationId: string;
      selector: string;
      selectorType: string;
      ts: number;
    }
  | {
      type: 'source.started';
      investigationId: string;
      source: string;
      obsType: string;
      value: string;
      ts: number;
    }
  | {
      type: 'observation.found';
      investigationId: string;
      source: string;
      field: string;
      value: string;
      confidence: number;
      manualReview?: boolean;
      ts: number;
    }
  | {
      type: 'source.finished';
      investigationId: string;
      source: string;
      status: 'ok' | 'error';
      count: number;
      error?: string;
      ts: number;
    }
  | { type: 'reasoning.step'; investigationId: string; text: string; ts: number }
  | { type: 'reasoning.delta'; investigationId: string; text: string; ts: number }
  | {
      type: 'reasoning.tool';
      investigationId: string;
      tool: string;
      input?: unknown;
      ts: number;
    }
  | {
      type: 'correlation.found';
      investigationId: string;
      ruleId: string;
      headline: string;
      severity?: string;
      ts: number;
    }
  | {
      type: 'investigation.finished';
      investigationId: string;
      status: InvestigationStatus;
      ts: number;
    }
  | {
      type: 'error';
      investigationId: string;
      scope: string;
      message: string;
      ts: number;
    };

export type InvestigationEventType = InvestigationEvent['type'];
export type EventHandler = (e: InvestigationEvent) => void;

export interface EventBus {
  emit(e: InvestigationEvent): void;
  on(handler: EventHandler): () => void;
}

/**
 * Minimal synchronous pub/sub. Synchronous delivery guarantees ordered, live
 * output: a subscriber sees events in exactly the order they were emitted, as
 * the work happens. A throwing subscriber must not break the engine, so handler
 * errors are isolated and routed to stderr.
 */
export class SimpleEventBus implements EventBus {
  private handlers = new Set<EventHandler>();

  emit(e: InvestigationEvent): void {
    for (const h of this.handlers) {
      try {
        h(e);
      } catch (err) {
        process.stderr.write(
          `event subscriber threw: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  on(handler: EventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
