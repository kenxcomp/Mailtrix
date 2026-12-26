import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { messageWarnings } from '../approval/warnings.ts';
import { finishedBody } from '../compose/body.ts';
import { subjectFor } from '../compose/headers.ts';
import { outgoingMessage, senderOf } from '../compose/outgoing.ts';
import { answerRecipients, checked, namedRecipients, withOrigins, type Recipients } from '../compose/recipients.ts';
import type { SourceMessage } from '../compose/source.ts';
import { givenText } from '../compose/text.ts';
import { dayBounds, localDay } from '../digest/catalog.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { RuleAction } from '../domain/contracts/schemas.ts';
import { dedupKey } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig, WriteSettings } from '../domain/types.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit, type AuditActor } from '../storage/audit.ts';
import { countDrafts, insertDraft, markSaveQueued, type NewDraftRow, type StoredDraft } from '../storage/drafts.ts';
import { isTaken, queueOperation } from '../storage/operations.ts';
import type { StoredRule } from '../storage/rulebook.ts';
import { readSource } from '../storage/source-messages.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { assertPolicy, Refusal } from './requests.ts';
import { required, rowId } from './service-context.ts';
import type { Draft, NewDraft } from './write-services.ts';

/**
 * Makes drafts and queues their saves (plan 3, section 6.3). The MCP process uses this module, so it must not import anything
 * that knows a credential, a provider, the network, the bytes of a message or the executor. Everything here runs inside a
 * transaction of the caller.
 */

/** Checks what the user or an agent asked for and fills in the rest. Nothing is stored yet. May throw a `Refusal`. */
export function prepareDraft(db: DatabaseSync, createdBy: 'cli' | 'mcp', input: NewDraft): NewDraftRow {
  const { kind, body, intent, saveTo = 'local', includeQuote = true } = input;
  const account = required(getAccount(db, input.accountId), 'account');
  const source = sourceOf(db, account.id, input);
  if (body !== undefined && intent !== undefined) throw new MailtrixError('invalid_input', 'give either the text or notes for it, not both');
  if (body === undefined && intent === undefined && kind !== 'forward') throw new MailtrixError('invalid_input', 'the draft needs a text or notes for it');
  if (kind === 'forward' && !includeQuote) throw new MailtrixError('invalid_input', 'a forward always holds the original');
  const draft: NewDraftRow = {
    id: randomUUID(), accountId: account.id, kind, messageId: source?.id ?? null, saveTo, ...recipientsOf(input, source, account.address), subject: subjectFor(kind, input.subject, source),
    text: body === undefined ? '' : written(body, LIMITS.draftTextMaxBytes, 'the text'), includeQuote, intent: intent === undefined ? null : notes(intent),
    state: intent === undefined ? 'ready' : 'generating', engine: intent === undefined ? 'given' : null, createdBy, rule: null,
  };
  // Both fail here rather than when somebody wants to send it.
  senderOf(account);
  finishedBody(kind, draft.text, includeQuote, source);
  if (saveTo === 'provider') draftsFolder(account, readWriteSettings(db, account.id));
  if (createdBy === 'mcp' && countDrafts(db, account.id, 'mcp') >= LIMITS.draftsMax) throw new Refusal('conflict', 'this account has too many drafts of agents; discard some first');
  return draft;
}

function sourceOf(db: DatabaseSync, accountId: string, { kind, messageId }: NewDraft): SourceMessage | null {
  if (kind === 'new') {
    if (messageId !== undefined) throw new MailtrixError('invalid_input', 'a new message has no original');
    return null;
  }
  if (messageId === undefined) throw new MailtrixError('invalid_input', 'name the message to answer or forward');
  const source = readSource(db, rowId(messageId, 'message'));
  return required(source?.accountId === accountId ? source : null, 'message');
}

/** Named ones take the place of those of the original. Copies alone are added to them. */
function recipientsOf({ kind, to = [], cc = [] }: Pick<NewDraft, 'kind' | 'to' | 'cc'>, source: SourceMessage | null, own: string): Recipients {
  if (to.length > 0 || kind === 'new' || kind === 'forward') return namedRecipients(to, cc);
  const answer = answerRecipients(kind, source!, own);
  return cc.length > 0 ? namedRecipients(answer.to, [...answer.cc, ...cc]) : checked(answer);
}

/** A text that says nothing would be sent as an empty message. */
export function written(text: string, maxBytes: number, what: string): string {
  const clean = givenText(text, maxBytes, what);
  if (clean.trim() === '') throw new MailtrixError('invalid_input', `${what} is empty`);
  return clean;
}
export function notes(intent: string): string {
  if (intent.length > LIMITS.draftIntentMaxChars) throw new MailtrixError('invalid_input', `the notes are longer than ${LIMITS.draftIntentMaxChars} characters`);
  return written(intent, LIMITS.draftTextMaxBytes, 'the notes');
}

/** Where the provider keeps drafts: null means that it knows itself. */
function draftsFolder(account: AccountConfig, settings: WriteSettings): string | null {
  assertPolicy(settings, 'save_draft');
  if (account.provider !== 'imap') return null;
  const folder = settings.folders.drafts?.path;
  if (folder === undefined) throw new Refusal('mailbox_missing', 'no drafts folder is known; set it with "mailtrix account set-folder"');
  return folder;
}

/** For the log. `prepareDraft` refuses only after it has found the message, so no other text gets there as its id. */
export const aboutNew = (actor: 'cli' | 'mcp', { accountId, messageId }: NewDraft, now: number) => ({ actor, now, accountId, messageId: messageId === undefined ? null : Number(messageId) });

/** Runs `make` and keeps a refusal for policy, support or a limit as a row in the log, which stays only if the caller does not roll back. */
export function refusable<T>(db: DatabaseSync, about: { actor: AuditActor; now: number; accountId: string; messageId?: number | null; draft?: string; rule?: number }, make: () => T): { value: T } | { refused: MailtrixError } {
  try {
    return { value: make() };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const { actor, now, accountId, messageId = null, draft, rule } = about;
    writeAudit(db, { at: now, actor, event: 'request.refused', accountId, messageId, outcome: `failed:${error.code}`, detail: { kind: 'save_draft', ...(draft === undefined ? {} : { draft }), ...(rule === undefined ? {} : { rule }) } });
    return { refused: error };
  }
}

/** The draft a rule asks for. Its notes are the rule's, and mail chooses nothing but its own sender as the recipient. */
export function insertRuleDraft(db: DatabaseSync, source: SourceMessage, rule: StoredRule, wish: NonNullable<RuleAction['draft']>, now: number): void {
  const about = { actor: 'daemon', now, accountId: source.accountId, messageId: source.id, rule: rule.id } as const;
  const made = refusable(db, about, () => {
    const account = getAccount(db, source.accountId)!;
    if (countDrafts(db, account.id, 'rule') >= LIMITS.draftsMax || countDrafts(db, account.id, 'rule', dayBounds(localDay(new Date(now))).start) >= LIMITS.draftsByRulePerDay) {
      throw new Refusal('conflict', 'rules have made too many drafts for this account');
    }
    try {
      senderOf(account);
      return {
        id: randomUUID(), accountId: account.id, kind: wish.kind, messageId: source.id, ...recipientsOf({ kind: wish.kind, to: wish.kind === 'forward' ? wish.to : [] }, source, account.address),
        subject: subjectFor(wish.kind, undefined, source), text: '', includeQuote: true, intent: notes(wish.intent), state: 'generating' as const, engine: null, createdBy: 'rule' as const,
        rule: { id: rule.id, authorization: rule.authorization! },
      };
    } catch (error) {
      // Nobody is there to correct it.
      throw error instanceof MailtrixError ? new Refusal(error.code, error.safeMessage) : error;
    }
  });
  if ('refused' in made) return;
  const saves = wish.save === 'provider' && 'value' in refusable(db, about, () => assertPolicy(readWriteSettings(db, source.accountId), 'save_draft'));
  insertDraft(db, { ...made.value, saveTo: saves ? 'provider' : 'local' }, now);
}

/** Queues the revision as it is. The operation holds its own copy. May throw a `Refusal`. */
export function queueSave(db: DatabaseSync, actor: 'cli' | 'daemon', draft: StoredDraft, now: number): void {
  const account = required(getAccount(db, draft.accountId), 'account');
  const folder = draftsFolder(account, readWriteSettings(db, account.id));
  const key = dedupKey.save(draft.id, draft.revision);
  if (isTaken(db, account.id, key, now)) throw new MailtrixError('conflict', 'this revision is saved already, waits for it, or it is not known whether it was');
  const source = draft.messageId === null ? null : required(readSource(db, draft.messageId), 'message');
  const { content, recipients, subject } = outgoingMessage(draft, account, source, { sent_copy: 'provider', sent_folder: null }, { id: randomUUID(), now });
  // What the user saves is not the rule's any more.
  queueOperation(db, actor, { accountId: account.id, kind: 'save_draft', params: { content, recipients, subject, folder }, rule: actor === 'daemon' ? draft.rule : null, draftId: draft.id, messageId: draft.messageId, dedupKey: key }, now);
  markSaveQueued(db, draft.id);
}

/** The draft as it would be sent. */
export function viewDraft(db: DatabaseSync, draft: StoredDraft): Draft {
  const account = required(getAccount(db, draft.accountId), 'account');
  const source = draft.messageId === null ? null : readSource(db, draft.messageId);
  const { id, accountId, kind, messageId, state, revision, to, cc, subject, engine, fallbackReason, createdBy, intent, saveTo, saveState } = draft;
  const text = finishedBody(kind, draft.text, draft.includeQuote, source);
  const warnings = messageWarnings({ kind, from: senderOf(account), recipients: withOrigins(kind, draft, source, createdBy), text, engine, author: createdBy, source, intent });
  return {
    id, accountId, kind, messageId: messageId === null ? null : String(messageId), state, revision, to, cc, subject, body: state === 'generating' ? null : text, engine, fallbackReason, createdBy,
    saveTo, saveState, warnings, createdAt: new Date(draft.createdAt), updatedAt: new Date(draft.updatedAt),
  };
}
