import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { intactContent } from '../approval/content.ts';
import { actionWarnings, messageWarnings } from '../approval/warnings.ts';
import { outgoingMessage } from '../compose/outgoing.ts';
import type { SourceMessage } from '../compose/source.ts';
import { cleanLine } from '../compose/text.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { Recipient, RemoteTarget, Warning } from '../domain/contracts/write-schemas.ts';
import { APPROVAL_VALIDITY, KEYWORD, NEEDED_POLICY, policyCovers, type ApprovalAction, type RequestActor, type SpecialFolder } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig, WriteSettings } from '../domain/types.ts';
import { getAccount } from '../storage/accounts.ts';
import { countOpen, insertRequest, openRequests, type StoredRequest } from '../storage/approvals.ts';
import { writeAudit } from '../storage/audit.ts';
import type { StoredDraft } from '../storage/drafts.ts';
import { messagePlaces, readSource, wasInInbox } from '../storage/source-messages.ts';
import { readWriteSettings, refusedFolders, smtpOf } from '../storage/write-settings.ts';
import { required } from './service-context.ts';
import type { RequestReceipt } from './write-services.ts';

/**
 * Makes requests and nothing else (plan 3, section 6.4). The MCP process uses this module, so it must not import anything
 * that knows a credential, a provider, the network, the bytes of a message or the executor.
 */
export interface Requester { db: DatabaseSync; now: number; actor: RequestActor }
/** A refusal for policy, support or a limit has left its audit row, which stays only if the caller does not roll back. */
export type Filed = { request: StoredRequest; warnings: Warning[] } | { refused: MailtrixError };

/** What a request will hold. `sameAs` tells whether an open one asks for the same thing. */
export interface Wanted {
  account: AccountConfig; action: ApprovalAction; source: SourceMessage | null; recipients: Recipient[]; subject: string | null;
  content: { warnings: Warning[] } & Record<string, unknown>; sameAs: readonly string[]; draft?: string;
}

/** Thrown while a request is put together. Becomes a row in the audit log and the answer. */
export class Refusal extends MailtrixError {}

/** Runs inside a write transaction of the caller. `prepare` may throw a `Refusal`. */
export function fileRequest(requester: Requester, about: { accountId: string; action: ApprovalAction; messageId: number | null }, prepare: () => Wanted): Filed {
  const { db, now, actor } = requester;
  try {
    return store(requester, prepare());
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    writeAudit(db, { at: now, actor, event: 'request.refused', accountId: about.accountId, messageId: about.messageId, outcome: `failed:${error.code}`, detail: { kind: about.action } });
    return { refused: error };
  }
}

/** What the content of a message means that was stored before it could have these fields. */
const BEFORE_ATTACHMENTS = { body_format: 'plain', html: null, attachments: [] };

function store({ db, now, actor }: Requester, { account, action, source, recipients, subject, content, sameAs, draft }: Wanted): Filed {
  const messageId = source?.id ?? null;
  const recipientsJson = JSON.stringify(recipients);
  // What a chat asks for is bound to its own preview and code. Nobody else gets its request, and it gets none of another.
  for (const open of actor === 'chat' ? [] : openRequests(db, account.id, action, messageId, now)) {
    if (open.actor === 'chat') continue;
    const intact = intactContent(open)?.content;
    const stored = intact && { ...BEFORE_ATTACHMENTS, ...intact } as Record<string, unknown> & { warnings: Warning[] };
    const isSame = stored && open.recipients_json === recipientsJson && open.subject === subject && sameAs.every((key) => JSON.stringify(stored[key]) === JSON.stringify(content[key]));
    if (isSame) return { request: open, warnings: stored.warnings };
  }
  if (actor !== 'cli' && countOpen(db, account.id, actor, now) >= LIMITS.approvalsOpenMax) throw new Refusal('conflict', 'too many requests wait for the user; approve or reject some first');
  const request = insertRequest(db, {
    id: randomUUID(), account_id: account.id, action, actor, target_message_id: messageId, target_key: source?.contentKey ?? null, recipients_json: recipientsJson, subject,
    content_json: JSON.stringify(content), created_at: now, expires_at: now + LIMITS[APPROVAL_VALIDITY[action]],
  }, { ...(recipients.length > 0 ? { recipients: recipients.length } : {}), ...(draft === undefined ? {} : { draft }) });
  return { request, warnings: content.warnings };
}

/** Throws a refusal after its row in the audit log was stored. */
export function toReceipt(filed: Filed): RequestReceipt {
  if ('refused' in filed) throw filed.refused;
  return { approvalId: filed.request.id, expiresAt: new Date(filed.request.expires_at), warnings: filed.warnings };
}

export function assertPolicy({ policy }: Pick<WriteSettings, 'policy'>, action: keyof typeof NEEDED_POLICY): void {
  const needed = NEEDED_POLICY[action];
  if (!policyCovers(policy, needed)) throw new Refusal('write_not_allowed', `the write policy of this account is ${policy}; this needs ${needed}`);
}

export type MailWish = { action: 'label'; label: string } | { action: 'archive' | 'quarantine' } | { action: 'move'; folder: string } | { action: 'delete'; permanent: boolean };

/** Label, archive, quarantine, move or delete one message. */
export function requestAction(requester: Requester, source: SourceMessage, wish: MailWish): Filed {
  const { db } = requester;
  return fileRequest(requester, { accountId: source.accountId, action: wish.action, messageId: source.id }, () => {
    const account = required(getAccount(db, source.accountId), 'account');
    const settings = readWriteSettings(db, account.id);
    const extra = wish.action === 'label' ? { label: validLabel(wish.label, account.provider) } : wish.action === 'delete' ? { permanent: wish.permanent } : {};
    assertPolicy(settings, wish.action);
    if (wish.action === 'delete' && wish.permanent && account.provider === 'gmail') throw new Refusal('unsupported', 'Gmail offers no permanent deletion to Mailtrix; without --permanent the message goes to the trash');
    const { target, mailboxes } = targetOf(db, account, settings, source, wish);
    if (mailboxes.length === 0) throw new MailtrixError('not_found', 'the message is in no synced mailbox any more');
    return {
      account, action: wish.action, source, recipients: [], subject: null, sameAs: ['target', 'label', 'permanent'],
      content: { target, mailboxes, ...extra, warnings: actionWarnings(wish.action, source) },
    };
  });
}

const DESTINATIONS = { archive: 'archive', quarantine: 'junk', delete: 'trash' } as const satisfies Record<string, SpecialFolder>;
type Move = { action: 'label' | 'archive' | 'quarantine' } | { action: 'move'; folder: string } | { action: 'delete'; permanent: boolean };

/** Every place that will be changed, and where the message goes. Fixed here: copies that appear later are not touched. */
export function targetOf(db: DatabaseSync, account: Pick<AccountConfig, 'provider'>, settings: Pick<WriteSettings, 'folders'>, source: SourceMessage, move: Move): { target: RemoteTarget; mailboxes: string[] } {
  const places = messagePlaces(db, source.id);
  const mailboxes = [...new Set(places.map(({ mailbox }) => mailbox))];
  // The content key of a provider with a feed is its name and the id of the message.
  if (account.provider !== 'imap') {
    if (move.action === 'move') throw new Refusal('unsupported', `${account.provider === 'gmail' ? 'Gmail' : 'Outlook'} has no moves to a folder in Mailtrix; use a ${account.provider === 'gmail' ? 'label' : 'category'} or the archive`);
    const id = source.contentKey.slice(source.contentKey.indexOf(':') + 1);
    const target = { id, places: places.flatMap(({ remoteId }) => remoteId ?? []) };
    if (account.provider === 'outlook') return { target: { provider: 'outlook', ...target }, mailboxes };
    const inbox = mailboxes.includes('INBOX') || wasInInbox(db, source.accountId, id);
    return { target: { provider: 'gmail', ...target, inbox }, mailboxes };
  }
  if (move.action === 'move') {
    const destination = validFolder(move.folder, settings);
    return { target: { provider: 'imap', locations: locationsOf(places.filter(({ mailbox }) => mailbox !== destination)), destination }, mailboxes };
  }
  const folder = move.action === 'label' || (move.action === 'delete' && move.permanent) ? null : DESTINATIONS[move.action];
  const destination = folder === null ? null : settings.folders[folder]?.path;
  if (destination === undefined) throw new Refusal('mailbox_missing', `no ${folder} folder is known; set it with "mailtrix account set-folder"`);
  const locations = locationsOf(places.filter(({ mailbox }) => mailbox !== destination && (move.action !== 'archive' || mailbox === 'INBOX')));
  return { target: { provider: 'imap', locations, destination }, mailboxes };
}
const locationsOf = (places: ReturnType<typeof messagePlaces>) => places.map(({ mailbox, uidValidity, uid }) => ({ mailbox, uidValidity, uid }));

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** The name of an own folder, as the server writes it. Whether it exists is known only to the server. */
export function validFolder(value: string, settings: Pick<WriteSettings, 'folders'> | null): string {
  if (value.trim() === '' || value.length > LIMITS.ruleTextMaxChars || CONTROL.test(value) || !value.isWellFormed()) throw new MailtrixError('invalid_input', `the folder must have 1 to ${LIMITS.ruleTextMaxChars} characters and no control characters`);
  const folder = value.toUpperCase() === 'INBOX' ? 'INBOX' : value;
  if (settings && refusedFolders(settings).includes(folder)) throw new MailtrixError('invalid_input', 'this is the folder for trash, junk, drafts or sent mail; name one of your own folders');
  return folder;
}

const GMAIL_SYSTEM_LABEL = /^(?:INBOX|SPAM|TRASH|UNREAD|STARRED|IMPORTANT|SENT|DRAFTS?|CHAT|CATEGORY_.*)$/i;

export function validLabel(value: string, provider: AccountConfig['provider']): string {
  const label = cleanLine(value);
  if (label === '' || label.length > LIMITS.ruleTextMaxChars) throw new MailtrixError('invalid_input', `the label must have 1 to ${LIMITS.ruleTextMaxChars} characters`);
  if (provider === 'imap' && !KEYWORD.test(label)) throw new MailtrixError('invalid_input', `an IMAP label has 1 to ${LIMITS.labelMaxChars} letters, digits, "_", "-" or "."`);
  if (provider === 'gmail' && GMAIL_SYSTEM_LABEL.test(label)) throw new MailtrixError('invalid_input', 'this is a system label of Gmail; name one of your own labels');
  return label;
}

export function assertReady({ state }: Pick<StoredDraft, 'state'>): void {
  if (state !== 'ready') throw new MailtrixError('conflict', state === 'generating' ? 'the draft is still being written' : 'the draft was discarded');
}
/** Before a draft leaves this computer: what was asked for is all there. */
export function assertComplete({ attachmentsState }: Pick<StoredDraft, 'attachmentsState'>): void {
  if (attachmentsState === 'wanted') throw new MailtrixError('conflict', 'the attachments of the original are still being fetched');
  if (attachmentsState === 'failed') throw new MailtrixError('conflict', 'the attachments of the original could not be fetched; try "mailtrix draft attach-original"');
}

/** Send a finished draft, or forward it if it is a forward. */
export function requestSending(requester: Requester, draft: StoredDraft): Filed {
  const { db, now } = requester;
  const action = draft.kind === 'forward' ? 'forward' : 'send';
  return fileRequest(requester, { accountId: draft.accountId, action, messageId: draft.messageId }, () => {
    assertReady(draft);
    assertComplete(draft);
    if (draft.kind !== 'forward' && draft.text.trim() === '') throw new MailtrixError('conflict', 'the draft has no text yet');
    const account = required(getAccount(db, draft.accountId), 'account');
    const settings = readWriteSettings(db, account.id);
    assertPolicy(settings, action);
    const source = draft.messageId === null ? null : required(readSource(db, draft.messageId), 'message');
    const { content, recipients, subject } = outgoingMessage(draft, account, source, sentCopyOf(account, settings), { id: randomUUID(), now });
    const warnings = messageWarnings({ kind: draft.kind, from: content.from, recipients, text: content.text, html: content.html, attachments: content.attachments, engine: draft.engine, author: draft.createdBy, source, intent: draft.intent });
    return { account, action, source, recipients, subject, sameAs: ['draft_id', 'draft_revision', 'from', 'text', 'body_format', 'html', 'attachments', 'sent_copy', 'sent_folder'], content: { ...content, warnings }, draft: draft.id };
  });
}

function sentCopyOf(account: AccountConfig, settings: WriteSettings) {
  if (account.provider !== 'imap') return { sent_copy: 'provider', sent_folder: null } as const;
  const smtp = smtpOf(account, settings);
  if (!smtp) throw new Refusal('unsupported', 'this account has no mail server for sending; run "mailtrix account set-smtp"');
  return { sent_copy: smtp.sentCopy, sent_folder: smtp.sentCopy === 'append' ? settings.folders.sent?.path ?? null : null };
}
