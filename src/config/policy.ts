import { PolicyError } from '../core/errors';
import type { OsintSource } from '../sources/types';

/**
 * Compliance-as-code (§9). The policy registry is the engine's hard gate over
 * every source. Three layers:
 *   1. Per-source `allowed` flag — false ⇒ never loaded, never called.
 *   2. Prohibited blocklist — sources that must NEVER exist (hard fail at load).
 *   3. Special-category / biometric gate — blocked unless explicit justification.
 * Consistent with fail-fast: a violation throws, it does not silently skip.
 */

/** Hard blocklist: stalkerware, illegally-obtained breach dumps, non-consensual
 *  tracking, untargeted face scraping. Registering any of these is a hard fail. */
export const PROHIBITED_SOURCE_IDS = new Set<string>([
  'dehashed', // plaintext credential reuse
  'stalkerware',
  'clearview', // untargeted facial-recognition DB — banned under EU AI Act Art. 5
  'pimeyes',
  'facecheck',
]);

/** Source ids requiring documented special-category (biometric) justification. */
export const SPECIAL_CATEGORY_SOURCE_IDS = new Set<string>([
  // none in the POC set; gate exists so adding one is a conscious, logged act
]);

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Evaluate a source against policy. Throws PolicyError for prohibited or
 * un-justified special-category sources (hard fail). Returns a decision for the
 * soft case (allowed flag off), which the registry uses to skip-but-log.
 */
export function evaluateSourcePolicy(
  source: OsintSource,
  opts: { allowSpecialCategory?: boolean } = {},
): PolicyDecision {
  const id = source.meta.id;

  if (PROHIBITED_SOURCE_IDS.has(id)) {
    throw new PolicyError(`source "${id}" is on the prohibited blocklist and cannot be loaded`, {
      sourceId: id,
    });
  }

  const isSpecial =
    source.meta.flags.includes('special_category') || SPECIAL_CATEGORY_SOURCE_IDS.has(id);
  if (isSpecial && !opts.allowSpecialCategory) {
    throw new PolicyError(
      `source "${id}" handles special-category/biometric data and requires explicit justification`,
      { sourceId: id },
    );
  }

  if (!source.meta.allowed) {
    return { allowed: false, reason: 'meta.allowed=false (compliance gate)' };
  }

  return { allowed: true, reason: 'ok' };
}
