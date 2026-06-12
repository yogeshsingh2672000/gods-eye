import { newId } from '../core/ids';
import type { Db } from '../db/port';

/**
 * Immutable audit trail (§9). Every investigation records who searched whom, why,
 * and with which sources — appended, never mutated.
 */
export function recordAudit(
  db: Db,
  args: {
    investigationId: string | null;
    operatorId: string;
    action: string;
    detail?: unknown;
  },
): void {
  db.insertAudit({
    id: newId(),
    investigationId: args.investigationId,
    operatorId: args.operatorId,
    action: args.action,
    detail: args.detail ?? null,
  });
}
