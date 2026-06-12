import { SourceError } from '../core/errors';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

interface NumverifyResponse {
  valid?: boolean;
  number?: string;
  international_format?: string;
  country_code?: string;
  country_name?: string;
  location?: string;
  carrier?: string;
  line_type?: string;
}

/**
 * numverify — phone → live carrier / line lookup. Official API, free tier
 * (100/mo). Key-gated like HIBP. Enriches the PHONE entity with carrier info
 * that the offline libphonenumber pass cannot provide.
 */
export const numverifySource: OsintSource = {
  meta: {
    id: 'numverify',
    name: 'numverify carrier lookup',
    method: 'api',
    model: 'FREE_AUTH',
    flags: ['apikey'],
    allowed: true,
    rateLimit: { rpm: 30, concurrency: 1 },
  },
  watches: ['PHONE'],
  produces: ['PHONE', 'ORG'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const key = ctx.config.NUMVERIFY_API_KEY;
    if (!key) throw new SourceError('numverify source invoked without NUMVERIFY_API_KEY');
    const phone = (trigger.value ?? '').replace(/[^\d+]/g, '');
    if (!phone) return;

    const res = await ctx.fetch(
      `https://apilayer.net/api/validate?access_key=${encodeURIComponent(
        key,
      )}&number=${encodeURIComponent(phone)}`,
      { cacheTtlMs: 24 * 3600_000, timeoutMs: 12_000 },
    );
    if (!res.ok) return;
    let body: NumverifyResponse;
    try {
      body = JSON.parse(res.text) as NumverifyResponse;
    } catch {
      return;
    }
    if (body.valid === undefined) return;

    ctx.emit({
      type: 'PHONE',
      value: body.international_format?.replace(/\s/g, '') ?? phone,
      confidence: body.valid ? 0.9 : 0.5,
      raw: body,
      entityAttributes: {
        carrier: body.carrier ?? null,
        lineType: body.line_type ?? null,
        country: body.country_name ?? null,
        location: body.location ?? null,
      },
    });
    if (body.carrier) {
      ctx.emit({ type: 'ORG', value: body.carrier, confidence: 0.6, relation: 'OWNS' });
    }
  },
};
