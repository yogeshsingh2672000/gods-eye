import { createHash } from 'node:crypto';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

function md5(s: string): string {
  return createHash('md5').update(s).digest('hex');
}
function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

interface GravatarAccount {
  url?: string;
  username?: string;
  display?: string;
  domain?: string;
  verified?: boolean;
}
interface GravatarEntry {
  hash?: string;
  profileUrl?: string;
  preferredUsername?: string;
  displayName?: string;
  name?: { formatted?: string } | undefined;
  thumbnailUrl?: string;
  aboutMe?: string;
  currentLocation?: string;
  accounts?: GravatarAccount[];
}

/**
 * Gravatar — email → public profile, avatar, linked accounts. Uses the no-auth
 * public profile JSON endpoint, keyed by the MD5 of the lowercased email
 * (Gravatar's stable public hash). A 404 simply means no public Gravatar.
 */
export const gravatarSource: OsintSource = {
  meta: {
    id: 'gravatar',
    name: 'Gravatar public profile',
    method: 'api',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
    rateLimit: { rps: 4, concurrency: 4 },
  },
  watches: ['EMAIL'],
  produces: ['AVATAR', 'PROFILE_URL', 'PERSON_NAME', 'USERNAME', 'ORG'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const email = (trigger.value ?? '').trim().toLowerCase();
    if (!email) return;
    const hash = md5(email);
    const res = await ctx.fetch(`https://www.gravatar.com/${hash}.json`, {
      headers: { accept: 'application/json' },
      cacheTtlMs: 24 * 3600_000,
      timeoutMs: 10_000,
    });
    if (res.status === 404) return; // no public Gravatar — not an error
    if (!res.ok) return;

    let entry: GravatarEntry | undefined;
    try {
      const body = JSON.parse(res.text) as { entry?: GravatarEntry[] };
      entry = body.entry?.[0];
    } catch {
      return;
    }
    if (!entry) return;

    const avatar = entry.thumbnailUrl ?? `https://www.gravatar.com/avatar/${hash}`;
    ctx.emit({
      type: 'AVATAR',
      value: avatar,
      confidence: 0.95,
      raw: { sha256: sha256(email) },
      relation: 'LINKED_TO',
    });

    if (entry.profileUrl) {
      ctx.emit({ type: 'PROFILE_URL', value: entry.profileUrl, confidence: 0.9, relation: 'LINKED_TO' });
    }

    const name = entry.displayName ?? entry.name?.formatted;
    if (name) {
      ctx.emit({
        type: 'PERSON_NAME',
        value: name,
        confidence: 0.85,
        entityAttributes: {
          aboutMe: entry.aboutMe,
          location: entry.currentLocation,
          gravatarHash: hash,
        },
        relation: 'RESOLVES_TO',
      });
    }

    if (entry.preferredUsername) {
      ctx.emit({
        type: 'USERNAME',
        value: entry.preferredUsername,
        confidence: 0.8,
        relation: 'LINKED_TO',
      });
    }

    for (const acct of entry.accounts ?? []) {
      if (acct.url) {
        ctx.emit({
          type: 'PROFILE_URL',
          value: acct.url,
          confidence: acct.verified ? 0.9 : 0.6,
          entityAttributes: { service: acct.domain, verified: acct.verified },
          manualReview: !acct.verified,
          relation: 'LINKED_TO',
        });
      }
      if (acct.username) {
        ctx.emit({ type: 'USERNAME', value: acct.username, confidence: 0.6, relation: 'LINKED_TO' });
      }
    }
  },
};
