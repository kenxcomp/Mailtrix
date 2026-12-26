import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { intactContent } from '../approval/content.ts';
import type { SourceMessage } from '../compose/source.ts';
import { dedupKey, NEEDED_POLICY, policyCovers, type OperationKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { openRequests } from '../storage/approvals.ts';
import { writeAudit } from '../storage/audit.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import { endExpiredClaims, isTaken, queueOperation, type RuleRef } from '../storage/operations.ts';
import type { StoredRule } from '../storage/rulebook.ts';
import { readSource } from '../storage/source-messages.ts';
import { loadSubject } from '../storage/subjects.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { backoffDelay } from '../sync/backoff.ts';
import { actingRules } from '../triage/rule-engine.ts';
import { insertRuleDraft } from './drafts.ts';
import { assertPolicy, requestAction, targetOf, validLabel } from './requests.ts';

type Queued = 'label' | 'archive' | 'quarantine' | 'kenotex_todo' | 'kenotex_event';
const refOf = ({ id, authorization }: StoredRule): RuleRef => ({ id, authorization: authorization! });

/**
 * What the user's rules and a threat set off for one new message (plan 3, section 6.7). Runs in the transaction of its triage
 * result, so that neither exists without the other. Returns true if an alert will follow instead of the usual notification.
 */
export function actOnMail(db: DatabaseSync, messageId: number, rules: StoredRule[], now: number): boolean {
  const subject = loadSubject(db, messageId)!;
  const decided = actingRules(rules, subject);
  const { level } = subject.security;
  if (!isThreat(subject) && Object.keys(decided).length === 0) return false;

  const source = readSource(db, messageId)!;
  const account = getAccount(db, source.accountId)!;
  const settings = readWriteSettings(db, account.id);
  const move = (kind: 'label' | 'archive' | 'quarantine', rule: StoredRule) => queue(db, source, kind, rule, now, () => {
    assertPolicy(settings, kind);
    const { target, mailboxes } = targetOf(db, account, settings, source, { action: kind });
    if (mailboxes.length === 0) throw new MailtrixError('not_found', 'the message is in no synced mailbox any more');
    return kind === 'label' ? { target, label: validLabel(rule.action.apply_label!, account.provider) } : { target };
  });

  const quarantines = decided.quarantine !== undefined && move('quarantine', decided.quarantine);
  if (!decided.quarantine) {
    if (decided.apply_label) move('label', decided.apply_label);
    // A rule for a sender that somebody forges must not hide the mail.
    if (decided.archive && level !== 'high') move('archive', decided.archive);
    if (isThreat(subject) && policyCovers(settings.policy, NEEDED_POLICY.quarantine)) requestQuarantine(db, source, now);
  }
  if (decided.kenotex) {
    queue(db, source, `kenotex_${decided.kenotex.action.kenotex!}`, decided.kenotex, now, () => {
      if (!kenotexCovers(readKenotexSettings(db), account.id)) throw new MailtrixError('write_not_allowed', 'the account is not enabled for Kenotex');
      // The action worker asks the model for them, which a transaction cannot wait for.
      return null;
    });
  }
  // Nobody wants to answer mail that may be a trap.
  if (decided.draft && level === 'none' && !decided.quarantine) insertRuleDraft(db, source, decided.draft, decided.draft.action.draft!, now);
  return quarantines;
}

export const isThreat = ({ security }: Pick<SourceMessage, 'security'>): boolean => security.level === 'high' && security.threat != null;

/** False if the operation cannot be made. The refusal is in the log. */
function queue(db: DatabaseSync, source: SourceMessage, kind: Queued, rule: StoredRule, now: number, prepare: () => object | null): boolean {
  const isItem = kind === 'kenotex_todo' || kind === 'kenotex_event';
  const key = isItem ? dedupKey.kenotex(kind, source.contentKey) : dedupKey.rule(kind, source.id);
  // An operation of a dead process may still hold the key.
  endExpiredClaims(db, 'daemon', source.accountId, now, (op) => now + backoffDelay(op.attempts, Math.random()));
  if (isTaken(db, source.accountId, key, now)) return true;
  try {
    queueOperation(db, 'daemon', { accountId: source.accountId, kind, params: prepare(), rule: refOf(rule), messageId: source.id, dedupKey: key }, now);
    return true;
  } catch (error) {
    if (!(error instanceof MailtrixError)) throw error;
    auditRefusal(db, 'operation.refused', source, kind, error.code, now, rule.id);
    return false;
  }
}

/** Whether an open request of anybody would put the message in quarantine from where it is now. */
export function asksForQuarantine(db: DatabaseSync, source: SourceMessage, now: number): boolean {
  const { accountId } = source;
  const open = openRequests(db, accountId, 'quarantine', source.id, now);
  if (open.length === 0) return false;
  try {
    const { target } = targetOf(db, getAccount(db, accountId)!, readWriteSettings(db, accountId), source, { action: 'quarantine' });
    return open.some((request) => { const seen = intactContent(request); return seen?.action === 'quarantine' && isDeepStrictEqual(seen.content.target, target); });
  } catch (error) {
    // Then it cannot be asked for either, and the attempt to do so leaves a refusal in the log.
    if (error instanceof MailtrixError) return false;
    throw error;
  }
}

/** Asks the user, once, to move dangerous mail out of the way. A refusal leaves its row in the log. */
export function requestQuarantine(db: DatabaseSync, source: SourceMessage, now: number): void {
  try {
    requestAction({ db, now, actor: 'daemon' }, source, { action: 'quarantine' });
  } catch (error) {
    if (!(error instanceof MailtrixError)) throw error;
    auditRefusal(db, 'request.refused', source, 'quarantine', error.code, now);
  }
}

function auditRefusal(db: DatabaseSync, event: 'operation.refused' | 'request.refused', source: SourceMessage, kind: OperationKind, code: string, now: number, rule?: number): void {
  writeAudit(db, { at: now, actor: 'daemon', event, accountId: source.accountId, messageId: source.id, outcome: `failed:${code}`, detail: { kind, ...(rule === undefined ? {} : { rule }) } });
}
