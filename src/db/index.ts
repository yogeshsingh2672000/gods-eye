import { loadConfig, type Config } from '../config/env';
import { SqliteDb } from './sqlite';
import type { Db } from './port';

export type { Db } from './port';

/**
 * The single seam where the storage backend is chosen. SQLite today; a Postgres
 * adapter implementing the same `Db` port drops in here later with no engine
 * changes. We never silently fall back to a different store.
 */
export function openDb(cfg: Config = loadConfig()): Db {
  return new SqliteDb(cfg.DATABASE_URL);
}
