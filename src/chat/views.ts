import type { DatabaseSync } from 'node:sqlite';
import { required } from '../app/service-context.ts';
import { createQueries } from '../app/queries.ts';
import { count, quotedLine, time } from '../approval/preview.ts';
import { attachmentWarnings } from '../compose/attachment-warnings.ts';
import { escapeMarkup, revealed, sanitize, unwrap, wrapTruncated } from '../content/boundary.ts';
import type { MessageRow } from '../domain/contracts/schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { WrappedText } from '../domain/text.ts';
import { getConversation, setHandles, type Conversation } from '../storage/chat-conversations.ts';
import { listUploads } from '../storage/chat-files.ts';
import { getDraft, type StoredDraft } from '../storage/drafts.ts';
import { loadRulebook } from '../storage/rulebook.ts';
import { listSections as storedSections } from '../storage/section-store.ts';
import { readSource } from '../storage/source-messages.ts';
import { instructionsInForce } from '../app/instruction-state.ts';
import { activeSpans } from './active.ts';
import type { ChatContext, Turn } from './context.ts';
import { nameMail } from './handles.ts';
import { hasOriginal } from './preview-facts.ts';
import { mailLines } from './preview.ts';
import type { Block, ChatMessage } from './transport.ts';

/**
 * What a chat can look at (plan 4B, sections 6.5 and 6.6). Each view has a form for the user and one for a model. `told.full`
 * holds what only a question at the level `full` may have: bodies and summaries of mail.
 */
export interface Told { metadata: string; full: string | null }
export interface View { shown: ChatMessage; told: Told }

const LIST_DEFAULT = 10;
const BODY_SHOWN = 12_000;
const BODY_TOLD = 8_000;
const RULES_SHOWN = 50;
export const code = (lines: readonly string[]): Block => ({ kind: 'code', text: lines.join('\n') });
/** The user's own words, in which nothing can be pressed. */
export const own = (text: string): Block => ({ kind: 'text', text, spans: activeSpans(text) });
const both = (text: string): Told => ({ metadata: text, full: null });
/** An error of the program as something to say. */
export const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
/** Of one field, as data for a model. */
const data = (value: string): string => wrapTruncated(value, LIMITS.outSubject).text;

/** The conversation as it is now. It ends with its bot, and without its account nothing can be asked. */
export const conversationOf = (db: DatabaseSync, t: Turn): Conversation => {
  const found = required(getConversation(db, t.conversationId), 'conversation');
  if (found.accountId !== t.accountId) throw new MailtrixError('not_found', 'the account of this chat was changed');
  return found;
};
/** Named wherever the bot has more than one. */
export const accountLines = (c: ChatContext, t: Turn): string[] => (c.bot.accountIds.length > 1 ? [`Account: ${t.accountId}`] : []);
const isFull = (c: ChatContext): boolean => c.bot.content === 'full';

const queries = (c: ChatContext, t: Turn) => createQueries(c.db, { accounts: [t.accountId], clock: { now: () => new Date(c.now()), sleep: () => Promise.reject(new Error('unused')) } });
/** Fields of a query are always wrapped. */
const plain = (value: string | null): string => (value === null ? '' : unwrap(value as WrappedText));
const senderOf = ({ from }: MessageRow): string => [plain(from.name), from.address === null ? '' : `<${plain(from.address)}>`].filter((part) => part !== '').join(' ') || '(unknown)';

/** Unread mail, newest first, or what a search finds. Everything that is shown gets a name in this conversation. */
export async function listMail(c: ChatContext, t: Turn, wish: { min_severity?: MessageRow['severity'] & string; limit?: number } | { query: string; from?: string; limit?: number }): Promise<View> {
  const about = { account_id: t.accountId, limit: wish.limit ?? LIST_DEFAULT };
  const isSearch = 'query' in wish;
  const { messages, next_cursor } = isSearch
    ? queries(c, t).search_emails({ ...about, query: wish.query, ...(wish.from === undefined ? {} : { from: wish.from }) })
    : queries(c, t).list_unread({ ...about, ...(wish.min_severity === undefined ? {} : { min_severity: wish.min_severity }) });
  // The query has a transaction of its own. A name of a message that is deleted meanwhile leads to nothing.
  const names = await c.writer.runShared(() => nameAll(c.db, t, messages.map(({ id }) => Number(id))));
  const title = isSearch ? 'Found' : 'Unread';
  if (messages.length === 0) return { shown: [code([...accountLines(c, t), isSearch ? 'Nothing found.' : 'No unread mail.'])], told: both(isSearch ? 'Nothing found.' : 'There is no unread mail.') };
  const more = next_cursor === null ? [] : ['There is more.'];
  const told = (full: boolean) => [`${title}: ${count(messages.length, 'message')}`, ...messages.map((row, index) => mailTold(names[index]!, row, full)), ...more].join('\n');
  return {
    shown: [code([...accountLines(c, t), `${title}: ${count(messages.length, 'message')}`, ...messages.flatMap((row, index) => ['', ...mailShown(names[index]!, row, isFull(c))]), ...(more.length > 0 ? ['', ...more] : [])])],
    told: { metadata: told(false), full: told(true) },
  };
}

/** Stores the names in the conversation. Inside a write transaction. */
function nameAll(db: DatabaseSync, t: Turn, ids: readonly number[]): string[] {
  let { handles } = conversationOf(db, t);
  const names = ids.map((id) => { const named = nameMail(handles, id); handles = named.handles; return named.handle; });
  setHandles(db, t.conversationId, handles);
  return names;
}

const sorted = ({ severity, category, unread }: MessageRow): string => [unread ? 'unread' : 'read', severity, category].filter((part) => part !== null).join(', ');
const mailShown = (name: string, row: MessageRow, full: boolean): string[] => [
  `${name}  ${time(row.received_at)}  ${sorted(row)}${row.security.level === 'none' ? '' : `  security: ${row.security.level}`}`, quotedLine(senderOf(row)), quotedLine(plain(row.subject)),
  ...(full && row.summary !== null ? [quotedLine(plain(row.summary))] : []),
];
const mailTold = (name: string, row: MessageRow, full: boolean): string => [
  `${name}: received ${time(row.received_at)}; ${sorted(row)}; security ${row.security.level}`, `  Sender: ${row.from.name ?? data('')} ${row.from.address ?? data('')}`, `  Subject: ${row.subject}`,
  ...(full && row.summary !== null ? [`  Summary: ${row.summary}`] : []),
].join('\n');

/** One mail with its text, as far as the bot may show it. */
export function showMail(c: ChatContext, t: Turn, id: number, handle: string): View {
  const source = required(readSource(c.db, id), 'message');
  if (source.accountId !== t.accountId) throw new MailtrixError('not_found', 'no such message');
  const { category, severity } = required(c.db.prepare('SELECT coalesce(user_category, category) AS category, severity FROM triage_results WHERE message_id = ?').get(id) ?? { category: null, severity: null }, 'message');
  const files = source.attachments.map((name, index) => `${index + 1}. ${quotedLine(name)}`);
  const state = [severity, category].filter((part) => part !== null).join(', ') || 'not sorted yet';
  const text = sanitize(source.bodyMain).trim();
  const shownText = text.length > BODY_SHOWN ? `${text.slice(0, BODY_SHOWN).toWellFormed()}\n[The rest is left out here.]` : text;
  const body = wrapTruncated(text, BODY_TOLD);
  const head = [
    `${handle}: received ${time(source.receivedAt)}; ${state}; security ${source.security.level}`, `Sender: ${data(source.fromName ?? '')} ${data(source.fromAddress ?? '')}`, `Subject: ${data(source.subject)}`,
    ...source.to.slice(0, 20).map((address) => `To: ${data(address)}`), ...source.cc.slice(0, 20).map((address) => `Cc: ${data(address)}`), ...source.attachments.slice(0, 20).map((name, index) => `Attachment ${index + 1}: ${data(name)}`),
  ].join('\n');
  return {
    shown: [
      code([...accountLines(c, t), `${handle}  ${state}`, ...mailLines(source), `To: ${count(source.to.length + source.cc.length, 'recipient')}`, ...source.to.slice(0, 20).map(quotedLine), ...source.cc.slice(0, 20).map((address) => quotedLine(`Cc: ${address}`)),
        files.length === 0 ? 'Attachments: none' : `Attachments: ${files.length}`, ...files, ...(isFull(c) ? [] : ['This bot does not show the text of mail.'])]),
      ...(isFull(c) && shownText !== '' ? [code([shownText])] : []),
    ],
    told: { metadata: `${head}\nThe text is not available here.`, full: `${head}\nText: ${body.text}${body.omittedChars > 0 ? `\nLeft out: ${count(body.omittedChars, 'character')}` : ''}` },
  };
}

export const currentDraft = (db: DatabaseSync, t: Turn): StoredDraft | null => {
  const { draftId } = conversationOf(db, t);
  const draft = draftId === null ? null : getDraft(db, draftId);
  return draft?.state === 'discarded' ? null : draft;
};

const WITHHELD = 'this draft can repeat the text of mail, which this bot does not show, so finish it at the terminal (mailtrix draft list) or begin a new one with /new or /reply';
/** Written while bodies of mail were allowed, and now the bot is at the lower level: nothing of it is available here (plan 4B, section 6.6). */
export const isWithheld = (c: ChatContext, t: Turn): boolean => !isFull(c) && currentDraft(c.db, t) !== null && conversationOf(c.db, t).draftHasMail;
/** The draft for a change or for sending. */
export function usableDraft(c: ChatContext, t: Turn): StoredDraft | null {
  if (isWithheld(c, t)) throw new MailtrixError('conflict', WITHHELD);
  return currentDraft(c.db, t);
}

const KINDS = { new: 'new message', reply: 'reply', reply_all: 'reply to everybody', forward: 'forward' } as const;
export const fileLine = ({ filename, mime_type, size }: Pick<AttachedFile, 'filename' | 'mime_type' | 'size'>): string[] => [quotedLine(filename), `  ${mime_type}, ${count(size, 'byte')}`];
export const fileWarnings = (files: readonly AttachedFile[]): string[] => attachmentWarnings(files).flatMap(({ code: name, values }) => [`! ${name}`, ...values.map(quotedLine)]);

/** Never the text of the original: only that it stands below. A draft that can repeat a body is told as one. */
export function showDraft(c: ChatContext, t: Turn): View {
  const draft = currentDraft(c.db, t);
  if (isWithheld(c, t)) return { shown: [own(sentence(WITHHELD))], told: both(sentence(WITHHELD)) };
  if (!draft) return { shown: [own('There is no draft in this chat. Begin with /new, /reply or /forward.')], told: both('There is no draft.') };
  const { draftHasMail } = conversationOf(c.db, t);
  const { kind, to, cc, subject, bodyFormat, attachments, attachmentsState, text } = draft;
  const waiting = attachmentsState === 'wanted' ? ['The attachments of the original are being fetched.'] : attachmentsState === 'failed' ? ['The attachments of the original could not be fetched. Try /attach original'] : [];
  const original = hasOriginal(draft) ? [kind === 'forward' ? 'The original stands below the text.' : 'A quote of the original stands below the text.'] : [];
  const told = [
    `Current draft: ${KINDS[kind]}`, ...to.map((address) => `To: ${data(address)}`), ...cc.map((address) => `Cc: ${data(address)}`), `Subject: ${data(subject)}`, `Format: ${bodyFormat}`,
    ...attachments.map(({ filename, mime_type, size }, index) => `File ${index + 1}: ${data(filename)} ${escapeMarkup(mime_type)}, ${count(size, 'byte')}`), ...waiting, ...original,
    text.trim() === '' ? 'It has no text yet.' : `<draft_text>\n${escapeMarkup(text)}\n</draft_text>`,
  ].join('\n');
  return {
    shown: [
      code([...accountLines(c, t), `Draft: ${KINDS[kind]}`, ...to.map((address) => quotedLine(`To: ${address}`)), ...cc.map((address) => quotedLine(`Cc: ${address}`)), 'Subject:', quotedLine(subject), `Format: ${bodyFormat}`,
        attachments.length === 0 ? 'Attachments: none' : `Attachments: ${attachments.length}`, ...attachments.flatMap((file, index) => { const [name, about] = fileLine(file); return [`${index + 1}. ${name}`, about!]; }), ...fileWarnings(attachments), ...waiting, ...original,
        ...(text.trim() === '' ? [kind === 'forward' ? 'No text of your own.' : 'No text yet. Write it with /body'] : [])]),
      ...(text.trim() === '' ? [] : [own(text)]),
    ],
    told: draftHasMail ? { metadata: 'There is a draft. It can repeat the text of mail, so nothing of it is given here.', full: told } : both(told),
  };
}

export function showUploads(c: ChatContext, t: Turn): View {
  const uploads = listUploads(c.db, t, c.now());
  if (uploads.length === 0) return { shown: [own('No file of this chat waits for a draft.')], told: both('No file waits.') };
  return {
    shown: [code([...accountLines(c, t), 'Files that wait for a draft:', ...uploads.flatMap(({ file }, index) => { const [name, about] = fileLine(file); return [`${index + 1}. ${name}`, about!]; }), 'Put one into the draft with: /attach <n>'])],
    told: both(uploads.map(({ file }, index) => `Upload ${index + 1}: ${data(file.filename)} ${escapeMarkup(file.mime_type)}, ${count(file.size, 'byte')}`).join('\n')),
  };
}

/** Those that touch the account. Only the ones that name it can be changed here. */
export function listRules(c: ChatContext, t: Turn): View {
  const rules = loadRulebook(c.db).rules.filter(({ match }) => match.account_id === undefined || match.account_id === t.accountId);
  if (rules.length === 0) return { shown: [code([...accountLines(c, t), 'There are no rules.'])], told: both('There are no rules.') };
  const kept = rules.slice(0, RULES_SHOWN);
  const more = rules.length > kept.length ? [`More rules: ${rules.length - kept.length}. See: mailtrix rule list`] : [];
  const state = ({ enabled, match }: (typeof rules)[number]) => `${enabled ? 'enabled' : 'disabled'}${match.account_id === undefined ? ', for every account: change it at the terminal' : ''}`;
  return {
    shown: [code([...accountLines(c, t), `Rules: ${rules.length}`, ...kept.flatMap((rule) => ['', `${rule.id}  ${state(rule)}`, quotedLine(rule.name), quotedLine(`if ${JSON.stringify(rule.match)}`), quotedLine(`then ${JSON.stringify(rule.action)}`)]), ...more])],
    told: both([...kept.map((rule) => `Rule ${rule.id} (${state(rule)}): ${escapeMarkup(JSON.stringify({ name: rule.name, match: rule.match, action: rule.action }))}`), ...more].join('\n')),
  };
}

export function listSections(c: ChatContext, t: Turn): View {
  const sections = storedSections(c.db);
  if (sections.length === 0) return { shown: [code([...accountLines(c, t), 'There are no digest sections. Add one with: mailtrix section add'])], told: both('There are no digest sections.') };
  return { shown: [code(['Digest sections:', ...sections.map(({ id, title }) => `${id}  ${quotedLine(title)}`)])], told: both(sections.map(({ id, title }) => `Section ${id}: ${escapeMarkup(title)}`).join('\n')) };
}

/** The text in force, as the user wrote it. It is in the frame of every question already, so a model gets it once more only on its wish. */
export function showInstructions(c: ChatContext): View {
  const { text, problem } = instructionsInForce(c.db, c.home);
  const head = [`Your standing instructions (MAILTRIX.md), ${count(Buffer.byteLength(text), 'byte')}. They count for every account.`, ...(problem === null ? [] : [`The file cannot be used now (${problem}). This is the newest text of the history.`])];
  return { shown: [code([...head, ...(text.trim() === '' ? ['They are empty.'] : ['', ...revealed(text).split('\n')])])], told: both(text.trim() === '' ? 'The instructions are empty.' : `<current_instructions>\n${escapeMarkup(text)}\n</current_instructions>`) };
}
