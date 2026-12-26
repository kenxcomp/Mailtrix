import type { AuditEvent } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { listAudit, verifyChain } from '../storage/audit.ts';
import { readTransaction } from '../storage/transaction.ts';
import { decodeCursor, page } from './read/cursor.ts';
import type { ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function auditService({ db }: ServiceContext): WriteServices['audit'] {
  return {
    /** The rows of a removed account stay, so its id is not checked. */
    list({ accountId, limit = LIMITS.listLimitDefault, cursor } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.listLimitMax) throw new MailtrixError('invalid_input', `the limit must be between 1 and ${LIMITS.listLimitMax}`);
      const before = cursor === undefined ? undefined : decodeCursor(cursor).id;
      const found = listAudit(db, { limit: limit + 1, ...(accountId === undefined ? {} : { accountId }), ...(before === undefined ? {} : { before }) });
      const { rows, next } = page(found, limit, ({ at, id }) => ({ at, id }));
      return {
        entries: rows.map((row) => ({
          id: String(row.id), at: row.at, actor: row.actor, event: row.event as AuditEvent, account_id: row.account_id,
          message_id: row.message_id === null ? null : String(row.message_id), approval_id: row.approval_id, outcome: row.outcome, detail: row.detail,
        })),
        next_cursor: next,
      };
    },
    verify() {
      const { coveredThrough, uncovered, brokenAt } = readTransaction(db, () => verifyChain(db));
      const id = (value: number | null) => (value === null ? null : String(value));
      return { ok: brokenAt === null, covered_through: id(coveredThrough), uncovered, broken_at: id(brokenAt) };
    },
  };
}
