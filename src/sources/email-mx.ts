import { resolveMx } from 'node:dns/promises';
import { emailDomain } from '../core/selector';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

/**
 * MX / format validation — email → deliverability plausibility, and the email's
 * domain (which seeds the domain-side of the cascade: WHOIS/DNS + crt.sh).
 * Purely passive: a DNS MX lookup never contacts the target.
 */
export const emailMxSource: OsintSource = {
  meta: {
    id: 'email-mx',
    name: 'Email MX / deliverability',
    method: 'native',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
    rateLimit: { concurrency: 8 },
  },
  watches: ['EMAIL'],
  produces: ['DOMAIN', 'DNS_RECORD'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const email = (trigger.value ?? '').trim().toLowerCase();
    const domain = emailDomain(email);
    if (!domain) return;

    let mx: { exchange: string; priority: number }[] = [];
    let deliverable = false;
    try {
      mx = await resolveMx(domain);
      deliverable = mx.length > 0;
    } catch {
      deliverable = false;
    }

    // Emit the domain so domain sources cascade off it.
    ctx.emit({
      type: 'DOMAIN',
      value: domain,
      confidence: 0.95,
      entityAttributes: { fromEmail: email, hasMx: deliverable },
      relation: 'LINKED_TO',
    });

    for (const r of mx.sort((a, b) => a.priority - b.priority).slice(0, 5)) {
      ctx.emit({
        type: 'DNS_RECORD',
        value: `MX ${r.priority} ${r.exchange}`,
        confidence: 0.9,
        raw: r,
        entityAttributes: { kind: 'MX' },
        relation: 'HAS_RECORD',
      });
    }
  },
};
