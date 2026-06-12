import type { EventBus, EventHandler, InvestigationEvent } from '../core/eventbus';

/**
 * Buffers bus events per investigation so an SSE client that connects mid-run
 * still receives the earlier events in order (replay), then live ones. This is
 * what lets the HTTP stream match the console 1:1 even with connection timing.
 */
export class EventHub {
  private readonly buffers = new Map<string, InvestigationEvent[]>();
  private readonly finished = new Set<string>();

  constructor(
    private readonly bus: EventBus,
    private readonly max = 2000,
  ) {
    this.bus.on((e) => {
      const arr = this.buffers.get(e.investigationId) ?? [];
      arr.push(e);
      if (arr.length > this.max) arr.shift();
      this.buffers.set(e.investigationId, arr);
      if (e.type === 'investigation.finished') this.finished.add(e.investigationId);
    });
  }

  replay(investigationId: string): InvestigationEvent[] {
    return this.buffers.get(investigationId) ?? [];
  }

  isFinished(investigationId: string): boolean {
    return this.finished.has(investigationId);
  }

  /** Subscribe to live events for one investigation. Returns an unsubscribe fn. */
  subscribe(investigationId: string, handler: EventHandler): () => void {
    return this.bus.on((e) => {
      if (e.investigationId === investigationId) handler(e);
    });
  }
}
