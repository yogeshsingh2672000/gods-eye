import type { CachedRateLimitedFetch } from '../core/fetcher';
import type { Observation } from '../core/types';
import type { OsintSource, SourceContext } from './types';

interface GhUser {
  login?: string;
  name?: string;
  company?: string;
  blog?: string;
  location?: string;
  bio?: string;
  email?: string;
  html_url?: string;
  public_repos?: number;
  followers?: number;
  created_at?: string;
}

function ghHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

/**
 * GitHub REST API — username/email → profile, org, links, and (with a token)
 * commit author emails. Official API, free, passive. Unauthenticated calls are
 * limited to 60/hr, so the commit-email harvest only runs when GITHUB_TOKEN is
 * set — that is rate-limit respect, not a silent fallback (the profile lookup
 * always runs).
 */
export const githubSource: OsintSource = {
  meta: {
    id: 'github',
    name: 'GitHub REST API',
    method: 'api',
    model: 'FREE_NOAUTH',
    flags: [],
    allowed: true,
    rateLimit: { rps: 2, concurrency: 2 },
  },
  watches: ['USERNAME', 'EMAIL'],
  produces: ['PERSON_NAME', 'ORG', 'PROFILE_URL', 'EMAIL', 'USERNAME'],

  async handle(trigger: Observation, ctx: SourceContext): Promise<void> {
    const token = ctx.config.GITHUB_TOKEN;
    const headers = ghHeaders(token);
    const value = (trigger.value ?? '').trim();
    if (!value) return;

    if (trigger.type === 'EMAIL') {
      // email → user(s) with that public email
      const res = await ctx.fetch(
        `https://api.github.com/search/users?q=${encodeURIComponent(value + ' in:email')}`,
        { headers, cacheTtlMs: 6 * 3600_000, timeoutMs: 12_000 },
      );
      if (!res.ok) return;
      try {
        const body = JSON.parse(res.text) as { items?: { login?: string }[] };
        for (const it of (body.items ?? []).slice(0, 5)) {
          if (it.login) {
            ctx.emit({
              type: 'USERNAME',
              value: it.login,
              confidence: 0.7,
              entityAttributes: { discoveredVia: 'github-email-search' },
              relation: 'LINKED_TO',
            });
          }
        }
      } catch {
        /* non-JSON */
      }
      return;
    }

    // USERNAME → profile
    const res = await ctx.fetch(`https://api.github.com/users/${encodeURIComponent(value)}`, {
      headers,
      cacheTtlMs: 6 * 3600_000,
      timeoutMs: 12_000,
    });
    if (res.status === 404) return; // no such user — not an error
    if (!res.ok) return;

    let user: GhUser;
    try {
      user = JSON.parse(res.text) as GhUser;
    } catch {
      return;
    }
    if (!user.login) return;

    ctx.emit({
      type: 'PROFILE_URL',
      value: user.html_url ?? `https://github.com/${user.login}`,
      confidence: 0.9,
      raw: {
        public_repos: user.public_repos,
        followers: user.followers,
        created_at: user.created_at,
      },
      entityAttributes: {
        service: 'github.com',
        bio: user.bio ?? null,
        location: user.location ?? null,
      },
      relation: 'LINKED_TO',
    });

    if (user.name) {
      ctx.emit({ type: 'PERSON_NAME', value: user.name, confidence: 0.7, relation: 'RESOLVES_TO' });
    }
    if (user.company) {
      ctx.emit({
        type: 'ORG',
        value: user.company.replace(/^@/, ''),
        confidence: 0.6,
        relation: 'MEMBER_OF',
      });
    }
    if (user.blog && /^https?:\/\//i.test(user.blog)) {
      ctx.emit({ type: 'PROFILE_URL', value: user.blog, confidence: 0.6, relation: 'LINKED_TO' });
    }
    if (user.email) {
      ctx.emit({ type: 'EMAIL', value: user.email, confidence: 0.8, relation: 'LINKED_TO' });
    }

    if (token) {
      await harvestCommitEmails(value, headers, ctx);
    } else {
      ctx.log.debug({ source: 'github' }, 'skipping commit-email harvest (no GITHUB_TOKEN)');
    }
  },
};

async function harvestCommitEmails(
  username: string,
  headers: Record<string, string>,
  ctx: SourceContext,
): Promise<void> {
  const fetcher: CachedRateLimitedFetch = ctx.fetch;
  const reposRes = await fetcher(
    `https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=3&sort=pushed`,
    { headers, cacheTtlMs: 6 * 3600_000 },
  );
  if (!reposRes.ok) return;
  let repos: { name?: string; fork?: boolean }[] = [];
  try {
    repos = JSON.parse(reposRes.text) as typeof repos;
  } catch {
    return;
  }
  const seen = new Set<string>();
  for (const repo of repos.filter((r) => !r.fork && r.name).slice(0, 2)) {
    if (ctx.checkStop()) return;
    const commitsRes = await fetcher(
      `https://api.github.com/repos/${encodeURIComponent(username)}/${encodeURIComponent(
        repo.name!,
      )}/commits?per_page=5`,
      { headers, cacheTtlMs: 6 * 3600_000 },
    );
    if (!commitsRes.ok) continue;
    try {
      const commits = JSON.parse(commitsRes.text) as {
        commit?: { author?: { email?: string; name?: string } };
      }[];
      for (const c of commits) {
        const email = c.commit?.author?.email;
        if (email && !email.endsWith('@users.noreply.github.com') && !seen.has(email)) {
          seen.add(email);
          ctx.emit({
            type: 'EMAIL',
            value: email,
            confidence: 0.55,
            manualReview: true,
            entityAttributes: { discoveredVia: 'github-commit', repo: repo.name },
            relation: 'LINKED_TO',
          });
        }
      }
    } catch {
      /* skip */
    }
  }
}
