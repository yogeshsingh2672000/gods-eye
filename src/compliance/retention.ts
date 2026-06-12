import type { Db } from '../db/port';

/** Remove investigations whose finished_at is older than the retention window. */
export function purgeExpired(
  db: Db,
  retentionDays: number,
  now: Date = new Date(),
): { investigations: number; cutoff: string } {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const res = db.purgeOlderThan(cutoff);
  return { investigations: res.investigations, cutoff };
}

/**
 * Data-subject erasure (GDPR right to erasure). Removes every investigation
 * whose selector matches the subject, cascading to all child rows.
 */
export function eraseSubject(db: Db, selector: string): { investigations: number } {
  return db.eraseSubject(selector);
}
