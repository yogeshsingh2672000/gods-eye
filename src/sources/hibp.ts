import { SourceError } from '../core/errors';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

interface HibpBreach {
  Name?: string;
  Title?: string;
  Domain?: string;
  BreachDate?: string;
  PwnCount?: number;
  DataClasses?: string[];
  IsVerified?: boolean;
}

/**
 * Have I Been Pwned API v3 — email → breach exposure (which breaches, what data
 * classes; never passwords). Official API, requires a key. Key-gated: only
 * registered when ENABLE_HIBP=true, and config has already guaranteed the key
 * exists (fail-fast at startup otherwise).
 */
export const hibpSource: OsintSource = {
  meta: {
    id: 'hibp',
    name: 'Have I Been Pwned (breaches)',
    method: 'api',
    model: 'PAID',
    flags: ['apikey'],
    allowed: true,
    rateLimit: { rpm: 10, concurrency: 1 },
  },
  watches: ['EMAIL'],
  produces: ['BREACH'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const key = ctx.config.HIBP_API_KEY;
    if (!key) {
      // Should never happen (config gate), but fail fast rather than no-op.
      throw new SourceError('HIBP source invoked without HIBP_API_KEY');
    }
    const email = (trigger.value ?? '').trim().toLowerCase();
    if (!email) return;

    const res = await ctx.fetch(
      `https://haveibeenpwned.com/api/v3/breachedaccount/${encodeURIComponent(
        email,
      )}?truncateResponse=false`,
      {
        headers: { 'hibp-api-key': key, accept: 'application/json' },
        cacheTtlMs: 6 * 3600_000,
        timeoutMs: 12_000,
      },
    );
    if (res.status === 404) return; // not found in any breach — clean
    if (res.status === 401) throw new SourceError('HIBP rejected the API key (401)');
    if (!res.ok) return;

    let breaches: HibpBreach[];
    try {
      breaches = JSON.parse(res.text) as HibpBreach[];
    } catch {
      return;
    }
    for (const b of breaches) {
      ctx.emit({
        type: 'BREACH',
        value: b.Name ?? b.Title ?? 'unknown',
        confidence: b.IsVerified ? 0.95 : 0.7,
        raw: b,
        entityAttributes: {
          domain: b.Domain ?? null,
          breachDate: b.BreachDate ?? null,
          pwnCount: b.PwnCount ?? null,
          dataClasses: b.DataClasses ?? [],
          verified: b.IsVerified ?? false,
        },
        relation: 'EXPOSED_IN',
      });
    }
  },
};
