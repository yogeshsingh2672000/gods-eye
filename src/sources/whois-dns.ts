import { resolve4, resolveNs, resolveTxt } from 'node:dns/promises';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

interface RdapEntity {
  roles?: string[];
  vcardArray?: unknown;
  handle?: string;
}
interface RdapResponse {
  ldhName?: string;
  events?: { eventAction?: string; eventDate?: string }[];
  entities?: RdapEntity[];
  nameservers?: { ldhName?: string }[];
  secureDNS?: { delegationSigned?: boolean };
}

/**
 * WHOIS/RDAP + DNS — domain → infra records and (often-redacted) registration
 * data. RDAP is the modern, structured WHOIS. Passive: queries registries and
 * DNS, not the target.
 */
export const whoisDnsSource: OsintSource = {
  meta: {
    id: 'whois-dns',
    name: 'WHOIS/RDAP + DNS',
    method: 'api',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
    rateLimit: { rps: 2, concurrency: 3 },
  },
  watches: ['DOMAIN'],
  produces: ['IP', 'DNS_RECORD', 'ORG'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const domain = (trigger.value ?? '').trim().toLowerCase();
    if (!domain || domain.split('.').length < 2) return;

    // --- DNS (best-effort, each lookup isolated) ---
    const [a, ns, txt] = await Promise.allSettled([
      resolve4(domain),
      resolveNs(domain),
      resolveTxt(domain),
    ]);

    if (a.status === 'fulfilled') {
      for (const ip of a.value.slice(0, 8)) {
        ctx.emit({ type: 'IP', value: ip, confidence: 0.85, relation: 'HOSTED_ON' });
      }
    }
    if (ns.status === 'fulfilled') {
      for (const server of ns.value.slice(0, 6)) {
        ctx.emit({
          type: 'DNS_RECORD',
          value: `NS ${server}`,
          confidence: 0.85,
          entityAttributes: { kind: 'NS' },
          relation: 'HAS_RECORD',
        });
      }
    }
    if (txt.status === 'fulfilled') {
      for (const rec of txt.value.slice(0, 6)) {
        const joined = rec.join('');
        ctx.emit({
          type: 'DNS_RECORD',
          value: `TXT ${joined.slice(0, 120)}`,
          confidence: 0.7,
          entityAttributes: { kind: 'TXT' },
          relation: 'HAS_RECORD',
        });
      }
    }
    if (ctx.checkStop()) return;

    // --- RDAP (registrar, dates, nameservers; registrant usually redacted) ---
    const res = await ctx.fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      headers: { accept: 'application/rdap+json, application/json' },
      cacheTtlMs: 24 * 3600_000,
      timeoutMs: 12_000,
    });
    if (res.ok) {
      try {
        const rdap = JSON.parse(res.text) as RdapResponse;
        const registrar = rdap.entities?.find((e) => e.roles?.includes('registrar'));
        const created = rdap.events?.find((e) => e.eventAction === 'registration')?.eventDate;
        const expires = rdap.events?.find((e) => e.eventAction === 'expiration')?.eventDate;
        if (registrar?.handle || created) {
          ctx.emit({
            type: 'ORG',
            value: registrar?.handle ?? `registration:${domain}`,
            confidence: 0.7,
            raw: { events: rdap.events },
            entityAttributes: {
              role: 'registrar',
              created: created ?? null,
              expires: expires ?? null,
              dnssec: rdap.secureDNS?.delegationSigned ?? null,
            },
            relation: 'OWNS',
          });
        }
      } catch {
        // non-RDAP body — skip
      }
    }
  },
};
