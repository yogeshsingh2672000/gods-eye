import type { Config } from '../config/env';
import { evaluateSourcePolicy } from '../config/policy';
import type { Logger } from '../core/logger';
import type { ObservationType, ScanProfile } from '../core/types';

import { crtshSource } from './crtsh';
import { emailDeriveSource } from './email-derive';
import { emailMxSource } from './email-mx';
import { githubSource } from './github';
import { gravatarSource } from './gravatar';
import { hibpSource } from './hibp';
import { numverifySource } from './numverify';
import { phoneSource } from './phone';
import { webProbeSource } from './web-probe';
import { whatsMyNameSource } from './whatsmyname';
import { whoisDnsSource } from './whois-dns';
import type { OsintSource } from './types';

/** Every source the build knows about (before policy / key gating). */
const ALL_SOURCES: OsintSource[] = [
  gravatarSource,
  emailMxSource,
  emailDeriveSource,
  phoneSource,
  crtshSource,
  whoisDnsSource,
  githubSource,
  whatsMyNameSource,
  webProbeSource,
  hibpSource,
  numverifySource,
];

export class Registry {
  private readonly byId = new Map<string, OsintSource>();
  private readonly byWatch = new Map<ObservationType, OsintSource[]>();
  readonly enabled: OsintSource[] = [];

  private constructor(sources: OsintSource[]) {
    for (const s of sources) {
      this.byId.set(s.meta.id, s);
      this.enabled.push(s);
      for (const w of s.watches) {
        const list = this.byWatch.get(w) ?? [];
        list.push(s);
        this.byWatch.set(w, list);
      }
    }
  }

  /** Construct a registry from an explicit source list (tests / embedding). */
  static of(sources: OsintSource[]): Registry {
    return new Registry(sources);
  }

  static build(cfg: Config, log: Logger): Registry {
    const selected: OsintSource[] = [];
    for (const source of ALL_SOURCES) {
      // Key-gating: skip optional key-gated sources unless explicitly enabled.
      if (source.meta.id === 'hibp' && !cfg.ENABLE_HIBP) continue;
      if (source.meta.id === 'numverify' && !cfg.ENABLE_NUMVERIFY) continue;

      // Policy gate (throws hard for prohibited / special-category sources).
      const decision = evaluateSourcePolicy(source);
      if (!decision.allowed) {
        log.warn({ source: source.meta.id, reason: decision.reason }, 'source disabled by policy');
        continue;
      }
      selected.push(source);
    }
    log.info(
      { count: selected.length, sources: selected.map((s) => s.meta.id) },
      'source registry built',
    );
    return new Registry(selected);
  }

  get(id: string): OsintSource | undefined {
    return this.byId.get(id);
  }

  /** Remove a source from routing (e.g., its one-time setup failed). */
  disable(id: string): void {
    const s = this.byId.get(id);
    if (!s) return;
    this.byId.delete(id);
    const i = this.enabled.indexOf(s);
    if (i >= 0) this.enabled.splice(i, 1);
    for (const w of s.watches) {
      const list = this.byWatch.get(w);
      if (list) this.byWatch.set(w, list.filter((x) => x !== s));
    }
  }

  /** Sources that watch `type` and are permitted under the scan profile. */
  sourcesFor(type: ObservationType, profile: ScanProfile): OsintSource[] {
    const list = this.byWatch.get(type) ?? [];
    if (profile === 'active') return list;
    // passive profile: exclude sources that contact target-owned infrastructure
    return list.filter((s) => !s.meta.flags.includes('active'));
  }

  /** Routing description for logging/inspection. */
  describeRouting(): Record<string, { watches: string[]; produces: string[]; flags: string[] }> {
    const out: Record<string, { watches: string[]; produces: string[]; flags: string[] }> = {};
    for (const s of this.enabled) {
      out[s.meta.id] = { watches: s.watches, produces: s.produces, flags: s.meta.flags };
    }
    return out;
  }
}
