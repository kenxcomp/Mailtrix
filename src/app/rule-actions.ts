import type { DatabaseSync } from 'node:sqlite';
import { moveParams } from '../actions/work.ts';
import { intactContent } from '../approval/content.ts';
import type { SourceMessage } from '../compose/source.ts';
import type { RemoteTarget } from '../domain/contracts/write-schemas.ts';
import { dedupKey, NEEDED_POLICY, policyCovers, type OperationKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { isMoved } from '../domain/place.ts';
import { getAccount } from '../storage/accounts.ts';
import { requestsAbout } from '../storage/approvals.ts';
import { writeAudit } from '../storage/audit.ts';
import { kenotexCovers, readKenotexSettings } from '../storage/kenotex-settings.ts';
import { endExpiredClaims, isRequestRefusedAfter, isTaken, queueOperation, type Operation, type RuleRef } from '../storage/operations.ts';
import type { StoredRule } from '../storage/rulebook.ts';
import { readSource } from '../storage/source-messages.ts';
import { loadSubject } from '../storage/subjects.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { backoffDelay } from '../sync/backoff.ts';
import { actingRules } from '../triage/rule-engine.ts';
import { insertRuleDraft } from './drafts.ts';
import { assertPolicy, requestAction, targetOf, validLabel } from './requests.ts';

type Queued = 'label' | 'archive' | 'quarantine' | 'move' | 'kenotex_todo' | 'kenotex_event';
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
  const move = (kind: 'label' | 'archive' | 'quarantine' | 'move', rule: StoredRule) => queue(db, source, kind, rule, now, () => {
    assertPolicy(settings, kind);
    const { target, mailboxes } = targetOf(db, account, settings, source, kind === 'move' ? { action: kind, folder: rule.action.move_to! } : { action: kind });
    if (mailboxes.length === 0) throw new MailtrixError('not_found', 'the message is in no synced mailbox any more');
    return kind === 'label' ? { target, label: validLabel(rule.action.apply_label!, account.provider) } : { target };
  });

  const quarantines = decided.quarantine !== undefined && move('quarantine', decided.quarantine);
  if (!decided.quarantine) {
    if (decided.apply_label) move('label', decided.apply_label);
    // A rule for a sender that somebody forges must not hide the mail.
    if (level !== 'high') {
      // Of two rules that take it out of the inbox, the user meant the one that says where to.
      if (decided.move_to) move('move', decided.move_to);
      else if (decided.archive) move('archive', decided.archive);
    }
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

const isThreat = ({ security }: Pick<SourceMessage, 'security'>): boolean => security.level === 'high' && security.threat != null;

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

/**
 * Whether the user is still to be asked about dangerous mail that a rule could not put in quarantine (`failed` is that
 * operation). Not if any request was rejected or has done it or may have; not if there was a question about the present
 * place and Junk folder after the failure or one is open; not if the question could not be made. And not yet while the
 * last word of the server is that the mail is not where the database has it: the next sync changes the place.
 */
export function needsQuestion(db: DatabaseSync, failed: Operation, now: number): boolean {
  const source = readSource(db, failed.messageId!)!;
  if (!isThreat(source)) return false;
  const requests = requestsAbout(db, source.accountId, 'quarantine', source.id, now);
  // Rejected, or approved without a certain failure. Where the mail was then does not matter.
  if (requests.some(({ status }) => status.decidedAt !== null && status.state !== 'failed') || isRequestRefusedAfter(db, failed)) return false;
  const present = quarantineTarget(db, source);
  // It cannot be asked for either, and the attempt to do so leaves a refusal in the log.
  if (!present) return true;
  if (present.provider === 'imap' && present.locations.length === 0) return false;
  if (failed.outcome === 'gone' && !isMoved(moveParams.parse(failed.params).target, present)) return false;
  return !requests.some(({ request, status }) => {
    const isGone = status.outcome === 'gone';
    if (!isGone && status.state !== 'pending' && request.created_at < failed.finishedAt!) return false;
    const seen = intactContent(request);
    if (seen?.action !== 'quarantine' || isMoved(seen.content.target, present)) return false;
    // A place that was wrong is wrong for every destination.
    return isGone || destinationOf(seen.content.target) === destinationOf(present);
  });
}

/** Only an IMAP account has a Junk folder that the user can change. */
const destinationOf = (target: RemoteTarget): string | null => (target.provider === 'imap' ? target.destination : null);

/** Where the message would be moved from now, or null if that is not possible. */
function quarantineTarget(db: DatabaseSync, source: SourceMessage): RemoteTarget | null {
  try {
    return targetOf(db, getAccount(db, source.accountId)!, readWriteSettings(db, source.accountId), source, { action: 'quarantine' }).target;
  } catch (error) {
    if (error instanceof MailtrixError) return null;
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
