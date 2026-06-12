import { emailLocalPart } from '../core/selector';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

/**
 * Email → candidate username / name. The email local-part is a *weak* signal:
 * it pivots the cascade toward username sources (WhatsMyName, GitHub), but is
 * marked low-confidence + manual-review because it is a guess, not a fact. This
 * encodes the plan's "never assert identity from a single weak hit" rule.
 */
export const emailDeriveSource: OsintSource = {
  meta: {
    id: 'email-derive',
    name: 'Email local-part heuristics',
    method: 'native',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
  },
  watches: ['EMAIL'],
  produces: ['USERNAME', 'PERSON_NAME'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const email = (trigger.value ?? '').trim().toLowerCase();
    const local = emailLocalPart(email);
    if (!local) return;

    // Strip a common "+tag" suffix.
    const base = local.split('+')[0]!;
    if (base.length >= 2 && /^[a-z0-9._-]+$/i.test(base)) {
      ctx.emit({
        type: 'USERNAME',
        value: base,
        confidence: 0.4,
        manualReview: true,
        entityAttributes: { derivedFrom: 'email-local-part' },
        relation: 'LINKED_TO',
      });
    }

    // first.last / first_last → a candidate name (very low confidence).
    const parts = base.split(/[._-]+/).filter((p) => p.length >= 2 && /^[a-z]+$/i.test(p));
    if (parts.length === 2) {
      const name = parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join(' ');
      ctx.emit({
        type: 'PERSON_NAME',
        value: name,
        confidence: 0.3,
        manualReview: true,
        entityAttributes: { derivedFrom: 'email-local-part' },
        relation: 'RESOLVES_TO',
      });
    }
  },
};
