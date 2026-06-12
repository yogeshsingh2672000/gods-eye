import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256hex } from './util';

export interface CachedResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  text: string;
  storedAt: number;
  expiresAt: number;
}

/**
 * Two-tier (memory + disk) HTTP response cache. Disk persistence means a
 * re-run of the same investigation within TTL makes zero new network calls —
 * even across separate CLI processes. Aggressive caching is also a courtesy to
 * upstream sources (fewer requests = fewer bans).
 */
export class CacheStore {
  private readonly dir: string;
  private readonly mem = new Map<string, CachedResponse>();

  constructor(baseDir = join(process.cwd(), '.cache', 'http')) {
    this.dir = baseDir;
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  static key(sourceId: string, method: string, url: string, body?: string): string {
    return sha256hex(`${sourceId}|${method.toUpperCase()}|${url}|${body ?? ''}`);
  }

  private path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  get(key: string, now = Date.now()): CachedResponse | undefined {
    const m = this.mem.get(key);
    if (m) {
      if (m.expiresAt > now) return m;
      this.mem.delete(key);
    }
    const p = this.path(key);
    if (!existsSync(p)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as CachedResponse;
      if (parsed.expiresAt > now) {
        this.mem.set(key, parsed);
        return parsed;
      }
    } catch {
      // corrupt cache file — treat as a miss (will be overwritten on next set)
    }
    return undefined;
  }

  set(key: string, value: CachedResponse): void {
    this.mem.set(key, value);
    try {
      writeFileSync(this.path(key), JSON.stringify(value), 'utf8');
    } catch {
      // disk cache is best-effort; an unwritable cache must not fail a fetch
    }
  }
}
