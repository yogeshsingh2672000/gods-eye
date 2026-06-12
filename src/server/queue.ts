import type { Config } from '../config/env';
import type { EventBus } from '../core/eventbus';
import { messageOf } from '../core/errors';
import type { Logger } from '../core/logger';
import type { SelectorType, ScanProfile } from '../core/types';
import type { Db } from '../db/port';
import type { JobMode } from '../db/port';
import { runInvestigation } from '../engine';

/**
 * Durable, SQLite-backed investigation worker — the pg-boss equivalent for the
 * POC. Jobs and investigation state live in the DB, so a run survives a process
 * restart: on start we requeue any job left 'running' by a crash and the worker
 * resumes it. Bounded concurrency lets multiple investigations run at once
 * without cross-talk (every event/row is keyed by investigationId).
 */
export class InvestigationWorker {
  private running = false;
  private active = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: { db: Db; bus: EventBus; log: Logger; config: Config },
    private readonly concurrency = 2,
    private readonly pollMs = 250,
  ) {}

  start(): void {
    const requeued = this.deps.db.resetStuckJobs();
    if (requeued > 0) {
      this.deps.log.warn({ requeued }, 'requeued jobs left running by a previous process');
    }
    this.running = true;
    this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => this.tick(), this.pollMs);
  }

  private tick(): void {
    if (!this.running) return;
    while (this.active < this.concurrency) {
      const job = this.deps.db.claimNextJob();
      if (!job) break;
      this.active++;
      void this.runJob(job.id, job.investigation_id, job.mode).finally(() => {
        this.active--;
      });
    }
    this.schedule();
  }

  private async runJob(jobId: string, investigationId: string, mode: JobMode): Promise<void> {
    const inv = this.deps.db.getInvestigation(investigationId);
    if (!inv) {
      this.deps.db.failJob(jobId, 'investigation row missing');
      return;
    }
    try {
      await runInvestigation(
        {
          selectorType: inv.selector_type as SelectorType,
          selector: inv.selector,
          purpose: inv.purpose,
          operatorId: inv.operator_id,
          scanProfile: inv.scan_profile as ScanProfile,
          mode,
          investigationId,
        },
        this.deps,
      );
      this.deps.db.completeJob(jobId);
    } catch (e) {
      this.deps.log.error({ jobId, err: messageOf(e) }, 'investigation job failed');
      this.deps.db.failJob(jobId, messageOf(e));
    }
  }
}
