import type { DatabaseSync } from 'node:sqlite';
import { writeOut } from '../app/draft-worker.ts';
import { aboutNew, placesOf, prepareDraft, refusable, written } from '../app/drafts.ts';
import { storeAttachments } from '../app/attachment-files.ts';
import { assertReady } from '../app/requests.ts';
import { revisable, revisedText, unanswered } from '../app/revise-draft.ts';
import { required } from '../app/service-context.ts';
import type { NewDraft } from '../app/write-services.ts';
import { finishedBody } from '../compose/body.ts';
import { parseAddress, sameAddress } from '../compose/address.ts';
import { subjectFor } from '../compose/headers.ts';
import { namedRecipients } from '../compose/recipients.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { BodyFormat, DraftKind } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import { openConfirmation } from '../storage/chat-confirmations.ts';
import { setConversationDraft } from '../storage/chat-conversations.ts';
import { listEntries } from '../storage/chat-entries.ts';
import { finishMessage } from '../storage/chat-inbox.ts';
import { listUploads, removeUpload } from '../storage/chat-files.ts';
import { wantOriginals } from '../storage/draft-attachments.ts';
import { editDraft, getDraft, insertDraft, type DraftEdit, type StoredDraft } from '../storage/drafts.ts';
import { readSource } from '../storage/source-messages.ts';
import { readTransaction } from '../storage/transaction.ts';
import { endOpen } from './confirm.ts';
import type { ChatContext, Turn } from './context.ts';
import { modelOf } from './standing.ts';
import { messageOf } from './targets.ts';
import { conversationOf, usableDraft } from './views.ts';

/** The draft of a conversation (plan 4B, section 6.11). It does nothing until it is sent, so no code is needed for it. */
export interface DraftWish { kind: DraftKind; mail?: string; to?: string[]; cc?: string[]; subject?: string; intent?: string; format?: BodyFormat }

const ADDRESS = /[^\s<>()[\]{}"'“”‘’,，;；:：、|]+@[^\s<>()[\]{}"'“”‘’,，;；:：、|]+/gu;
/** The addresses that the listed user has typed in this conversation. Only these count as chosen by the user. */
function typedAddresses(db: DatabaseSync, t: Turn): string[] {
  const texts = listEntries(db, t).filter(({ isTyped }) => isTyped).map(({ text }) => text);
  return texts.flatMap((text) => text.match(ADDRESS) ?? []).flatMap((word) => parseAddress(word.replace(/^[^\p{L}\p{N}]+|[.!?*]+$/gu, '')) ?? []);
}
const typedAmong = (typed: readonly string[], { to, cc }: { to: readonly string[]; cc: readonly string[] }): string[] => [...to, ...cc].filter((address) => typed.some((one) => sameAddress(one, address)));

const ownerOf = (db: DatabaseSync, t: Turn) => required(getAccount(db, t.accountId), 'account');

/** Makes a draft and makes it the current one. With notes, a model writes the text first, from no more than the bot may show. */
export async function startDraft(c: ChatContext, t: Turn, wish: DraftWish): Promise<void> {
  const { db } = c;
  const { kind, mail, to, cc, subject, intent, format = 'markdown' } = wish;
  const made = await c.writer.runShared(() => {
    const messageId = mail === undefined ? undefined : messageOf(db, t, mail);
    const source = messageId === undefined ? null : readSource(db, messageId);
    const input: NewDraft = {
      accountId: t.accountId, kind, bodyFormat: format, ...(messageId === undefined ? {} : { messageId: String(messageId) }), ...(to === undefined ? {} : { to }), ...(cc === undefined ? {} : { cc }),
      ...(subject === undefined ? {} : { subject }), ...(intent === undefined ? {} : { intent }),
      // A quote is text of a mail, which this chat must not have at the lower level.
      includeQuote: kind === 'forward' || c.bot.content === 'full', ...(kind === 'forward' && source !== null && source.attachments.length > 0 ? { attachOriginal: 'all' as const } : {}),
    };
    return { source, ...refusable(db, aboutNew('chat', input, c.now()), () => prepareDraft(db, 'chat', input)) };
  });
  if ('refused' in made) throw made.refused;
  const { value: draft, source } = made;
  const owner = ownerOf(db, t);
  const hasMail = t.usedMail ?? false;
  const out = draft.intent === null ? null : await writeOut(modelOf(c, t.accountId), owner, draft.messageId, { kind, author: 'chat', intent: draft.intent, source, bodyFormat: format, hasMail }, t.signal, c.bot.content);
  await c.writer.run(owner, () => {
    conversationOf(db, t);
    const now = c.now();
    insertDraft(db, { ...draft, state: 'ready', ...out?.written, typed: typedAmong(typedAddresses(db, t), draft) }, now);
    setConversationDraft(db, t.conversationId, { id: draft.id, hasMail: hasMail || (out?.usedMail ?? false) });
    // The code of the draft before this one would send what nobody sees here any more.
    endSending(c, t, now);
    finishMessage(db, t.inboxId);
  });
  if (draft.attachmentsState === 'wanted') c.ports.onWork();
}

/** Ends what waits for a code to send a draft. A code for something else stays. */
function endSending(c: ChatContext, t: Turn, now: number): void {
  if ((openConfirmation(c.db, t.conversationId)?.draftId ?? null) !== null) endOpen(c, t.conversationId, 'changed', now);
}

/** Every change makes a waiting code useless at once, in the transaction of the change. Also ends the message: after a crash nothing is done twice. `usedMail`: a text for it was written from a body. */
async function changeDraft(c: ChatContext, t: Turn, change: (draft: StoredDraft, now: number) => void, usedMail = false): Promise<void> {
  const { db } = c;
  await c.writer.run(ownerOf(db, t), () => {
    const draft = openDraft(c, t);
    const now = c.now();
    change(draft, now);
    // Only a new draft is free of it again.
    if (usedMail || t.usedMail) setConversationDraft(db, t.conversationId, { id: draft.id, hasMail: true });
    endSending(c, t, now);
    finishMessage(db, t.inboxId);
  });
}
function openDraft(c: ChatContext, t: Turn): StoredDraft {
  const draft = usableDraft(c, t);
  if (!draft) throw new MailtrixError('not_found', 'there is no draft in this chat; begin with /new, /reply or /forward');
  assertReady(draft);
  return draft;
}

export interface Revision { wish?: string; body?: string; subject?: string; to?: string[]; cc?: string[]; format?: BodyFormat }
/** Text, subject, recipients or format. `wish` says how a model has to change the text, `body` is the text as the user typed it. */
export async function reviseDraft(c: ChatContext, t: Turn, revision: Revision): Promise<void> {
  const { db } = c;
  const seen = readTransaction(db, () => ({ ...openDraft(c, t), hasMail: conversationOf(db, t).draftHasMail }));
  const next = { ...seen, bodyFormat: revision.format ?? seen.bodyFormat };
  const { text, usedMail } = revision.wish === undefined ? { text: null, usedMail: false } : await textFor(c, t, next, revision.wish);
  await changeDraft(c, t, (draft, now) => {
    if (text !== null && (draft.id !== seen.id || draft.revision !== seen.revision)) throw new MailtrixError('conflict', 'the draft was changed while the model wrote');
    editDraft(db, 'chat', draft, editOf(db, t, draft, revision, text), now);
  }, usedMail);
}

/** A draft without a text takes the wish as notes for one. A wish that can repeat a body is kept from a model just like such a text. */
async function textFor(c: ChatContext, t: Turn, draft: StoredDraft & { hasMail: boolean }, wish: string): Promise<{ text: string; usedMail: boolean }> {
  const runner = modelOf(c, t.accountId);
  const owner = ownerOf(c.db, t);
  const hasMail = t.usedMail ?? false;
  if (draft.text.trim() !== '') return { text: await revisedText(runner, owner, { ...draft, hasMail: draft.hasMail || hasMail }, revisable(draft, wish), t.signal), usedMail: false };
  const source = draft.messageId === null ? null : readSource(c.db, draft.messageId);
  const { written: { text, fallbackReason }, usedMail } = await writeOut(runner, owner, draft.messageId, { kind: draft.kind, author: 'chat', intent: wish, source, bodyFormat: draft.bodyFormat, hasMail }, t.signal, c.bot.content);
  // The wish is an instruction, and nobody may take it for the text of the mail.
  if (fallbackReason !== null) throw unanswered(fallbackReason === 'no_model' ? null : fallbackReason);
  return { text, usedMail };
}

function editOf(db: DatabaseSync, t: Turn, draft: StoredDraft, { body, subject, to, cc, format }: Revision, text: string | null): DraftEdit {
  const source = draft.messageId === null ? null : readSource(db, draft.messageId);
  const edit: DraftEdit = {};
  if (to !== undefined || cc !== undefined) {
    const recipients = namedRecipients(to ?? draft.to, cc ?? draft.cc);
    // What the user has typed earlier can be out of the entries by now.
    Object.assign(edit, recipients, { typed: typedAmong([...draft.typed, ...typedAddresses(db, t)], recipients) });
  }
  if (subject !== undefined) edit.subject = subjectFor('new', subject, null);
  if (format !== undefined) edit.bodyFormat = format;
  if (body !== undefined) edit.written = { text: written(body, LIMITS.draftTextMaxBytes, 'the text'), engine: 'given' };
  else if (text !== null) edit.written = { text, engine: 'llm' };
  // Fails here rather than when somebody wants to send it.
  finishedBody({ ...draft, bodyFormat: format ?? draft.bodyFormat, text: edit.written?.text ?? draft.text }, source);
  return edit;
}

/** Puts an upload of this conversation into the draft, by its number in the list. */
export async function attachUpload(c: ChatContext, t: Turn, place: number): Promise<void> {
  await changeDraft(c, t, (draft, now) => {
    const upload = listUploads(c.db, t, now)[place - 1];
    if (!upload) throw new MailtrixError('not_found', 'no file with this number waits; see /attach');
    storeAttachments(c.db, c.home, 'chat', draft, [...draft.attachments, upload.file], { settled: false }, now);
    removeUpload(c.db, upload.id);
  });
}
/** The daemon fetches them; the draft cannot be sent before they are here. */
export async function attachOriginal(c: ChatContext, t: Turn, selection: 'all' | number[]): Promise<void> {
  await changeDraft(c, t, (draft, now) => {
    if (draft.kind !== 'forward' || draft.messageId === null) throw new MailtrixError('invalid_input', 'only a forward can have attachments of an original');
    wantOriginals(c.db, 'chat', draft, placesOf(selection, required(readSource(c.db, draft.messageId), 'message'), true) as 'all' | number[], now);
  });
  c.ports.onWork();
}
export async function detachFile(c: ChatContext, t: Turn, place: number): Promise<void> {
  await changeDraft(c, t, (draft, now) => {
    if (!draft.attachments[place - 1]) throw new MailtrixError('not_found', 'the draft has no file with this number; see /draft');
    storeAttachments(c.db, c.home, 'chat', draft, draft.attachments.filter((_, index) => index !== place - 1), { settled: false }, now);
  });
}

/** Whether the files of the original are still on their way. */
export const isWaitingForFiles = (db: DatabaseSync, id: string): boolean => getDraft(db, id)?.attachmentsState === 'wanted';
