import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Bearer auth. Accepts `Authorization: Bearer <key>` or, for EventSource clients
 * that cannot set headers, `?token=<key>`. Unauthenticated requests are rejected
 * with 401. Health checks are exempt.
 */
export function makeAuthHook(keys: string[]) {
  const allowed = new Set(keys);
  return async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (req.url === '/health' || req.url.startsWith('/health?')) return;

    let token = '';
    const header = req.headers['authorization'];
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      token = header.slice(7).trim();
    }
    if (!token) {
      const q = req.query as Record<string, unknown> | undefined;
      if (q && typeof q.token === 'string') token = q.token;
    }
    if (!allowed.has(token)) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };
}
