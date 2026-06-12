import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

/**
 * Web probe — domain → homepage title/server. This is the one source that
 * directly contacts TARGET-OWNED infrastructure, so it is flagged `active` and
 * is skipped entirely under the `passive` scan profile. It exists mainly to make
 * the passive/active gate real and testable.
 */
export const webProbeSource: OsintSource = {
  meta: {
    id: 'web-probe',
    name: 'Target homepage probe',
    method: 'scrape',
    model: 'FREE_NOAUTH',
    flags: ['active'],
    allowed: true,
    rateLimit: { rps: 1, concurrency: 2 },
  },
  watches: ['DOMAIN'],
  produces: ['PROFILE_URL', 'ORG'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const domain = (trigger.value ?? '').trim().toLowerCase();
    if (!domain || domain.split('.').length < 2) return;
    const url = `https://${domain}/`;
    const res = await ctx.fetch(url, {
      cacheTtlMs: 6 * 3600_000,
      timeoutMs: 10_000,
      respectRobots: true,
      retries: 1,
    });
    if (!res.ok) return;
    const titleMatch = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(res.text);
    const title = titleMatch?.[1]?.trim();
    ctx.emit({
      type: 'PROFILE_URL',
      value: url,
      confidence: 0.7,
      entityAttributes: {
        title: title ?? null,
        server: res.headers['server'] ?? null,
        poweredBy: res.headers['x-powered-by'] ?? null,
      },
      relation: 'HOSTED_ON',
    });
  },
};
