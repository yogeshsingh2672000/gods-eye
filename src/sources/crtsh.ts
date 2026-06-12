import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

interface CrtEntry {
  name_value?: string;
  issuer_name?: string;
  not_before?: string;
  not_after?: string;
}

const MAX_SUBDOMAINS = 25;

/**
 * crt.sh (Certificate Transparency) — domain → subdomains + cert hints. CT logs
 * are fully public; querying them never touches the target's infrastructure.
 * Discovered subdomains are emitted as DOMAINs so the cascade continues
 * (bounded by maxDepth + dedup).
 */
export const crtshSource: OsintSource = {
  meta: {
    id: 'crtsh',
    name: 'crt.sh Certificate Transparency',
    method: 'api',
    model: 'FREE_NOAUTH',
    flags: ['slow'],
    allowed: true,
    rateLimit: { rps: 1, concurrency: 1 },
  },
  watches: ['DOMAIN'],
  produces: ['DOMAIN', 'CERT'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const domain = (trigger.value ?? '').trim().toLowerCase();
    if (!domain || domain.split('.').length < 2) return;

    const res = await ctx.fetch(
      `https://crt.sh/?q=${encodeURIComponent('%.' + domain)}&output=json`,
      { headers: { accept: 'application/json' }, cacheTtlMs: 12 * 3600_000, timeoutMs: 25_000 },
    );
    if (!res.ok || !res.text.trim()) return;

    let entries: CrtEntry[];
    try {
      entries = JSON.parse(res.text) as CrtEntry[];
    } catch {
      return; // crt.sh occasionally returns HTML under load — treat as no data
    }

    const subdomains = new Set<string>();
    const issuers = new Set<string>();
    for (const e of entries) {
      if (e.issuer_name) issuers.add(e.issuer_name);
      for (const nv of (e.name_value ?? '').split(/\n+/)) {
        const name = nv.trim().toLowerCase().replace(/^\*\./, '');
        if (
          name &&
          name !== domain &&
          name.endsWith('.' + domain) &&
          !name.includes(' ') &&
          !name.includes('@')
        ) {
          subdomains.add(name);
        }
      }
      if (ctx.checkStop()) return;
    }

    let emitted = 0;
    for (const sub of subdomains) {
      if (emitted >= MAX_SUBDOMAINS) break;
      ctx.emit({
        type: 'DOMAIN',
        value: sub,
        confidence: 0.75,
        entityAttributes: { discoveredVia: 'crt.sh', parent: domain },
        relation: 'LINKED_TO',
      });
      emitted++;
    }

    if (issuers.size > 0) {
      ctx.emit({
        type: 'CERT',
        value: `${entries.length} certs · ${subdomains.size} subdomains`,
        confidence: 0.8,
        raw: { issuers: [...issuers].slice(0, 10), certCount: entries.length },
        relation: 'HAS_RECORD',
      });
    }
  },
};
