/**
 * Minimal robots.txt parser + matcher (REP, Google-style longest-match). Used
 * by the fetch layer to honor crawl directives on scrape-type requests. Not a
 * full RFC implementation — it covers User-agent / Allow / Disallow, which is
 * what the compliance gate needs.
 */

export interface RobotsRules {
  allow: string[];
  disallow: string[];
}

export function parseRobots(text: string, userAgent: string): RobotsRules {
  const uaToken = userAgent.toLowerCase();
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let current: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (field === 'allow' && current) {
      current.allow.push(value);
      lastWasAgent = false;
    } else if (field === 'disallow' && current) {
      current.disallow.push(value);
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }

  // Pick the most specific matching group: longest agent token that is a prefix
  // of our UA; fall back to '*'.
  let best: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let bestLen = -1;
  for (const g of groups) {
    for (const a of g.agents) {
      const matches = a === '*' ? true : uaToken.includes(a);
      const len = a === '*' ? 0 : a.length;
      if (matches && len > bestLen) {
        best = g;
        bestLen = len;
      }
    }
  }
  if (!best) return { allow: [], disallow: [] };
  return { allow: best.allow, disallow: best.disallow };
}

/** Longest-match decision: most specific rule wins; ties favor Allow. */
export function pathAllowed(rules: RobotsRules, path: string): boolean {
  const target = path || '/';
  let allowLen = -1;
  let disallowLen = -1;
  for (const a of rules.allow) {
    if (a !== '' && matchesRule(a, target)) allowLen = Math.max(allowLen, a.length);
  }
  for (const d of rules.disallow) {
    if (d === '') continue; // "Disallow:" with empty value means allow all
    if (matchesRule(d, target)) disallowLen = Math.max(disallowLen, d.length);
  }
  if (disallowLen < 0) return true;
  return allowLen >= disallowLen;
}

function matchesRule(rule: string, path: string): boolean {
  // Support the common '*' wildcard and '$' end-anchor.
  if (!rule.includes('*') && !rule.includes('$')) {
    return path.startsWith(rule);
  }
  const escaped = rule
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '.*')
    .replace(/\\\$/g, '$');
  try {
    return new RegExp('^' + escaped).test(path);
  } catch {
    return path.startsWith(rule.replace(/[*$]/g, ''));
  }
}
