import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Config } from '../config/env';
import type { EventBus, InvestigationEvent } from '../core/eventbus';
import { newId } from '../core/ids';
import { GodsEyeError } from '../core/errors';
import type { Logger } from '../core/logger';
import { validateSelector } from '../core/selector';
import type { JobMode } from '../db/port';
import type { Db } from '../db/port';
import { makeAuthHook } from './auth';
import type { EventHub } from './hub';

const CreateBody = z.object({
  selectorType: z.enum(['email', 'username', 'phone', 'domain', 'name']),
  selector: z.string().min(1),
  purpose: z.string().min(1, 'purpose is required (compliance gate)'),
  operator: z.string().optional(),
  profile: z.enum(['passive', 'active']).optional(),
  mode: z.enum(['deterministic', 'agentic']).optional(),
});

export interface AppDeps {
  db: Db;
  bus: EventBus;
  log: Logger;
  config: Config;
  hub: EventHub;
  apiKeys: string[];
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', makeAuthHook(deps.apiKeys));

  app.get('/health', async () => ({ ok: true, ts: Date.now() }));

  // Start an investigation (enqueued; runs on the durable worker).
  app.post('/investigations', async (req, reply) => {
    const parsed = CreateBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const body = parsed.data;
    let selector: string;
    try {
      selector = validateSelector(body.selectorType, body.selector);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }

    const id = newId();
    deps.db.createInvestigation({
      id,
      selector_type: body.selectorType,
      selector,
      purpose: body.purpose,
      operator_id: body.operator ?? 'api',
      scan_profile: body.profile ?? deps.config.SCAN_PROFILE,
      status: 'queued',
    });
    const mode: JobMode = body.mode ?? 'deterministic';
    deps.db.enqueueJob({ id: newId(), investigationId: id, mode });
    deps.bus.emit({ type: 'investigation.queued', investigationId: id, selector, ts: Date.now() });

    return reply.code(202).send({ id, status: 'queued', stream: `/investigations/${id}/stream` });
  });

  // Status + dossier.
  app.get('/investigations/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = deps.db.getInvestigation(id);
    if (!inv) return reply.code(404).send({ error: 'not found' });
    const job = deps.db.getJobByInvestigation(id);
    return reply.send({
      id: inv.id,
      selectorType: inv.selector_type,
      selector: inv.selector,
      purpose: inv.purpose,
      operator: inv.operator_id,
      scanProfile: inv.scan_profile,
      status: inv.status,
      job: job ? { status: job.status, attempts: job.attempts, error: job.error } : null,
      error: inv.error,
      startedAt: inv.started_at,
      finishedAt: inv.finished_at,
      dossier: inv.dossier_json ? JSON.parse(inv.dossier_json) : null,
    });
  });

  app.get('/investigations', async () => {
    return deps.db.listInvestigations(50).map((i) => ({
      id: i.id,
      selector: i.selector,
      selectorType: i.selector_type,
      status: i.status,
      startedAt: i.started_at,
      finishedAt: i.finished_at,
    }));
  });

  // SSE — the same bus events the console prints, in order.
  app.get('/investigations/:id/stream', (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = deps.db.getInvestigation(id);
    if (!inv) {
      void reply.code(404).send({ error: 'not found' });
      return;
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // disable proxy buffering
    });

    const send = (e: InvestigationEvent): void => {
      raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };

    let closed = false;
    let unsub = (): void => {};
    const heartbeat = setInterval(() => {
      if (!closed) raw.write(': ping\n\n');
    }, 15_000);
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsub();
      raw.end();
    };

    // Replay buffered events, then attach live (in order).
    for (const e of deps.hub.replay(id)) send(e);
    if (deps.hub.isFinished(id)) {
      cleanup();
      return;
    }
    unsub = deps.hub.subscribe(id, (e) => {
      send(e);
      if (e.type === 'investigation.finished') cleanup();
    });
    req.raw.on('close', cleanup);
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    const status = err instanceof GodsEyeError && err.category === 'input' ? 400 : 500;
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: message }, 'request error');
    void reply.code(status).send({ error: message });
  });

  return app;
}
