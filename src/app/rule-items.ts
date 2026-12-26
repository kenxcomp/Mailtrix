import type { DatabaseSync } from 'node:sqlite';
import type { SourceMessage } from '../compose/source.ts';
import { dayBounds, localDay } from '../digest/catalog.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { KenotexContent } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Item } from '../kenotex/item.ts';
import { withoutLinks } from '../kenotex/proposal.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import { audit, countRuleItems, endOperation, setParams, type Operation } from '../storage/operations.ts';
import { itemContent, requestItem } from './kenotex-requests.ts';

export type ItemOperation = Operation & { kind: 'kenotex_todo' | 'kenotex_event' };
export const isItem = (op: Operation): op is ItemOperation => op.kind === 'kenotex_todo' || op.kind === 'kenotex_event';

/**
 * Settles what a rule's operation will create, once, or asks the user instead (plan 3, section 6.9). Runs in a write
 * transaction, in which the operation was found to be pending still.
 */
export function settleItem(db: DatabaseSync, op: ItemOperation, source: SourceMessage, proposed: Item, now: number): void {
  const settings = readKenotexSettings(db);
  if (!kenotexCovers(settings, op.accountId)) {
    audit(db, 'daemon', 'operation.refused', op, now, 'failed:write_not_allowed');
    endOperation(db, 'daemon', op, 'failed:write_not_allowed', now);
    return;
  }
  const item = withoutLinks(proposed);
  if (op.kind === `kenotex_${item.kind}` && source.security.level === 'none' && countRuleItems(db, op.accountId, dayBounds(localDay(new Date(now))).start) < LIMITS.kenotexByRulePerDay) {
    setParams(db, op.id, { ...itemContent(item, source, settings), warnings: [] } satisfies KenotexContent);
    return;
  }
  // First, because an open operation for the same item would refuse the request.
  endOperation(db, 'daemon', op, 'needs_approval', now);
  try {
    requestItem({ db, now, actor: 'daemon' }, source, item);
  } catch (error) {
    if (!(error instanceof MailtrixError)) throw error;
  }
}
