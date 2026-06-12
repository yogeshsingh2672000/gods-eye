import { parsePhoneNumberFromString } from 'libphonenumber-js';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

/**
 * libphonenumber — phone → validity, region, line type, E.164. Fully offline
 * and passive: no network, no contact with the number. Enriches the PHONE
 * entity in place (same canonical value ⇒ attributes merge onto it).
 */
export const phoneSource: OsintSource = {
  meta: {
    id: 'libphonenumber',
    name: 'libphonenumber-js validation',
    method: 'native',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
  },
  watches: ['PHONE'],
  produces: ['PHONE'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const raw = (trigger.value ?? '').trim();
    if (!raw) return;
    const parsed = parsePhoneNumberFromString(raw.startsWith('+') ? raw : `+${raw}`);
    if (!parsed) {
      ctx.emit({
        type: 'PHONE',
        value: raw,
        confidence: 0.3,
        entityAttributes: { valid: false, reason: 'unparseable' },
      });
      return;
    }
    ctx.emit({
      type: 'PHONE',
      value: parsed.number, // E.164
      confidence: parsed.isValid() ? 0.9 : 0.5,
      raw: {
        country: parsed.country,
        type: parsed.getType(),
        possible: parsed.isPossible(),
        valid: parsed.isValid(),
      },
      entityAttributes: {
        valid: parsed.isValid(),
        possible: parsed.isPossible(),
        country: parsed.country ?? null,
        lineType: parsed.getType() ?? null,
        e164: parsed.number,
        national: parsed.formatNational(),
        international: parsed.formatInternational(),
      },
    });
  },
};
