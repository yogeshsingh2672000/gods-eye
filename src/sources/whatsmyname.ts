import type { Observation } from '../core/types';
import type { OsintSource, SetupContext, SourceContext } from './types';

interface WmnSite {
  name: string;
  uri_check: string;
  e_string?: string;
  e_code?: number;
  m_string?: string;
  m_code?: number;
  cat?: string;
  valid?: boolean;
}

let SITES: WmnSite[] | null = null;

/**
 * WhatsMyName — username → presence across many sites, consuming the project's
 * `wmn-data.json` natively (no Sherlock/Maigret shell-out). Username enumeration
 * is exact-match and prone to false positives (sites that 200 for any handle)
 * and false negatives (captcha/JS/rate-limits), so every hit is low-confidence
 * and flagged for manual review.
 */
export const whatsMyNameSource: OsintSource = {
  meta: {
    id: 'whatsmyname',
    name: 'WhatsMyName username enumeration',
    method: 'scrape',
    model: 'FREE_NOAUTH',
    flags: ['slow', 'errorprone'],
    allowed: true,
    // Different host per request, so cap concurrency rather than per-host rps.
    rateLimit: { concurrency: 10 },
  },
  watches: ['USERNAME'],
  produces: ['PROFILE_URL'],

  async setup(ctx: SetupContext): Promise<void> {
    if (SITES) return;
    const res = await ctx.fetch(ctx.config.WMN_DATA_URL, {
      cacheTtlMs: 7 * 24 * 3600_000,
      timeoutMs: 20_000,
    });
    if (!res.ok) {
      throw new Error(`could not load wmn-data.json (HTTP ${res.status})`);
    }
    const data = JSON.parse(res.text) as { sites?: WmnSite[] };
    SITES = (data.sites ?? []).filter((s) => s.valid !== false && s.uri_check.includes('{account}'));
    ctx.log.info({ source: 'whatsmyname', sites: SITES.length }, 'loaded WhatsMyName data');
  },

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const username = (trigger.value ?? '').trim();
    if (!username || !SITES) return;

    const sites = SITES.slice(0, ctx.config.WMN_MAX_SITES);
    const concurrency = 10;
    let index = 0;

    const worker = async (): Promise<void> => {
      while (index < sites.length) {
        if (ctx.checkStop()) return;
        const site = sites[index++]!;
        const url = site.uri_check.replace('{account}', encodeURIComponent(username));
        try {
          const res = await ctx.fetch(url, {
            cacheTtlMs: 6 * 3600_000,
            timeoutMs: 10_000,
            retries: 1,
            respectRobots: ctx.config.WMN_RESPECT_ROBOTS,
          });
          const codeMatch = site.e_code == null ? res.ok : res.status === site.e_code;
          const stringMatch = site.e_string ? res.text.includes(site.e_string) : true;
          const missingMatch = site.m_string ? res.text.includes(site.m_string) : false;
          if (codeMatch && stringMatch && !missingMatch) {
            const confidence = site.e_string ? 0.6 : 0.4;
            ctx.emit({
              type: 'PROFILE_URL',
              value: url,
              confidence,
              manualReview: true, // exact-match enumeration → always verify
              entityAttributes: { site: site.name, category: site.cat ?? null },
              relation: 'LINKED_TO',
            });
          }
        } catch {
          // A single site failing (timeout, TLS, block) is expected at this
          // scale — skip it, never abort the sweep.
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  },
};
