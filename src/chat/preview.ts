import { ACTIONS, count, ORIGINS, QUOTE_MARK, quotedLine, time, WARNINGS } from '../approval/preview.ts';
import type { RequestContent } from '../approval/content.ts';
import type { SourceMessage } from '../compose/source.ts';
import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import type { AttachedFile, MessageContent, RemoteTarget, Warning } from '../domain/contracts/write-schemas.ts';
import type { RuleAction, RuleMatch } from '../domain/contracts/schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import { revealed, revealedLine } from '../content/boundary.ts';
import { activeSpans } from './active.ts';
import { compareLines, shortDiff } from './diff.ts';
import type { Span } from './styled-body.ts';
import type { Block, ChatMessage } from './transport.ts';

/**
 * What a user reads before the code (plan 4B, section 6.9). Pure: the same facts give the same preview when the code comes
 * back. Everything but the user's own text stands in fixed width, with a mark before each line that somebody else wrote.
 */
export interface AccountName { id: string; address: string }
/** The user's own text with its styles, and what follows it: the quote or the original. Both together are the plain part that is sent. */
export interface MessageBody { own: { text: string; spans: readonly Span[] }; rest: string }
export interface MailFacts { request: RequestContent; source: SourceMessage | null; warnings: readonly Warning[]; /** Null for all but a message that is sent. */ body: MessageBody | null }

const accountLine = ({ id, address }: AccountName): string => `Account: ${id} (${address})`;
/** What will be stored or written as it stands, so nothing in it may stay unseen. */
const exactLine = (text: string): string => `${QUOTE_MARK}${revealedLine(text)}`;
const code = (lines: readonly string[]): Block => ({ kind: 'code', text: lines.join('\n') });

/** One request, or several of the same kind. */
export function requestPreview(account: AccountName, mails: readonly MailFacts[]): ChatMessage {
  const [first] = mails;
  const { request } = first!;
  if (request.action === 'send' || request.action === 'forward') return messagePreview(account, request, first!);
  if (!isMailAction(request)) throw new MailtrixError('unsupported', 'a chat has no preview for this');
  const head = request.action === 'delete' ? [request.content.permanent ? CHAT_TEXT.erase : CHAT_TEXT.trash, ...(request.content.permanent ? [] : [ACTIONS.delete.undo])] : [headOf(request.action, mails.length)];
  const effect = request.action === 'label' ? ['Label to add:', exactLine(request.content.label)] : goesTo(request.action, request.content.target);
  const one = mails.length === 1;
  return [code([
    ...head, accountLine(account), ...effect,
    ...mails.flatMap(({ request: { content }, source, warnings }, index) => ('target' in content ? [
      ...(one ? [] : ['', `${index + 1}.`]), ...mailLines(source), ...placesOf(content.target, content.mailboxes), ...warningLines(warnings),
    ] : [])),
  ])];
}

type MailAction = Extract<RequestContent, { action: 'delete' | 'label' | 'archive' | 'quarantine' | 'move' }>;
const isMailAction = (request: RequestContent): request is MailAction => 'target' in request.content;

function headOf(action: 'label' | 'archive' | 'quarantine' | 'move', many: number): string {
  const { what, undo } = ACTIONS[action];
  return `${many === 1 ? what : what.replace('a message', `${many} messages`)}. ${undo}`;
}

/** Who wrote a mail, what about and when. */
export function mailLines(source: SourceMessage | null): string[] {
  if (source === null) return ['The message is not stored any more.'];
  const sender = [source.fromName, source.fromAddress === null ? null : `<${source.fromAddress}>`].filter((part) => part).join(' ');
  const { level, codes } = source.security;
  return [
    'From:', quotedLine(sender || '(unknown)'), 'Subject:', quotedLine(source.subject), `Received: ${time(source.receivedAt)}`,
    ...(level === 'none' ? [] : [`Security level: ${level}${codes.length > 0 ? ` (${codes.join(', ')})` : ''}`]),
  ];
}

function placesOf(target: RemoteTarget, mailboxes: readonly string[]): string[] {
  const changed = target.provider === 'imap' ? [...new Set(target.locations.map(({ mailbox }) => mailbox))] : mailboxes;
  return changed.length === 0 ? ['It is in no mailbox where this would change anything.'] : ['It is in:', ...changed.map(quotedLine)];
}

const PLACES = { delete: 'the trash', archive: 'the archive', quarantine: 'Junk', move: 'the folder' } as const;
function goesTo(action: keyof typeof PLACES, target: RemoteTarget): string[] {
  if (target.provider !== 'imap') return action === 'delete' ? [] : [`Goes to ${PLACES[action]} of the provider.`];
  return target.destination === null ? [] : ['Goes to the folder:', exactLine(target.destination)];
}

/** Every warning with its reason, and the values that it is about. */
export const warningLines = (warnings: readonly Warning[]): string[] =>
  (warnings.length === 0 ? [] : [`Warnings: ${warnings.length}`, ...warnings.flatMap(({ code: name, values }) => [`! ${WARNINGS[name]} (${name})`, ...values.map(quotedLine)])]);

function messagePreview(account: AccountName, { action, content, recipients, subject }: Extract<RequestContent, { action: 'send' | 'forward' }>, { source, warnings, body }: MailFacts): ChatMessage {
  const about = (value: string) => warnings.filter(({ code: name, values }) => PER_VALUE.has(name) && values.includes(value)).map(({ code: name }) => name);
  const marks = (value: string) => { const names = about(value); return names.length === 0 ? [] : [`  ! ${names.join(', ')}`]; };
  const { own, rest } = body!;
  return [
    code([
      `${ACTIONS[action].what}. ${ACTIONS[action].undo}`, accountLine(account), `From: ${content.from}`,
      `Recipients: ${recipients.length}`,
      ...recipients.flatMap(({ address, field, origin }) => [`${quotedLine(`${field === 'to' ? 'To' : 'Cc'}: ${address}`)} (${ORIGINS[origin]})`, ...marks(address)]),
      'Subject:', quotedLine(subject ?? ''),
      ...(source === null ? [] : [`${action === 'forward' ? 'Forwards' : 'Answers'} this message:`, ...mailLines(source)]),
      `Format: ${content.body_format === 'markdown' ? 'Markdown, sent as HTML and as plain text' : 'plain text'}`,
      ...filesOf(content.attachments ?? [], marks), ...sentCopy(content), ...(warnings.length === 0 ? ['Warnings: none'] : warningLines(warnings)),
      `Text: ${count(content.text.split('\n').length, 'line')}, ${count([...content.text].length, 'character')}${rest === '' ? '' : action === 'forward' ? '. The original stands below it in fixed width.' : '. The quote stands below it in fixed width.'}`,
    ]),
    ...bodyBlocks(own, rest),
  ];
}
/** Their values are addresses or names of files, which have a line of their own. */
const PER_VALUE = new Set(['new_recipient', 'external_domain', 'lookalike_address', 'attachment_dangerous', 'attachment_disguised', 'attachment_macro']);

/** One below the other they are exactly the text that is sent. */
function bodyBlocks({ text, spans }: MessageBody['own'], rest: string): Block[] {
  const own = (value: string): Block => ({ kind: 'text', text: value, spans: [...spans, ...activeSpans(value)] });
  if (rest === '') return text === '' ? [] : [own(text)];
  const start = rest.search(/[^\n]/);
  const original: Block = { kind: 'code', text: start < 0 ? rest : rest.slice(start) };
  return text === '' ? [original] : [own(text + '\n'.repeat(Math.max(0, start - 1))), original];
}

function filesOf(files: readonly AttachedFile[], marks: (value: string) => string[]): string[] {
  if (files.length === 0) return ['Attachments: none'];
  return [`Attachments: ${files.length}`, ...files.flatMap(({ filename, mime_type, size, sha256, origin }, index) => [
    `${index + 1}. ${origin === 'original' ? 'from the original' : 'from you'}`, quotedLine(filename), `  ${mime_type}, ${count(size, 'byte')}, SHA-256 ${sha256.slice(0, 12)}`, ...marks(filename),
  ])];
}

function sentCopy({ sent_copy, sent_folder }: MessageContent): string[] {
  if (sent_copy === 'provider') return [];
  if (sent_copy === 'server') return ['Copy in Sent: left to the mail server'];
  return sent_folder === null ? ['Copy in Sent: none, because no Sent folder is known'] : ['Copy in Sent goes to the folder:', quotedLine(sent_folder)];
}

/** `complete`: the whole new text, for a comparison that would be too long. A change that nobody could see is shown by its number. */
export function instructionsPreview({ before, after, revision }: { before: string; after: string; revision: number | null }, complete: boolean): ChatMessage {
  return [code([
    'CHANGE your standing instructions (MAILTRIX.md). They count for every account.',
    `Based on: ${revision === null ? 'the file as you changed it yourself' : `revision ${revision}`}`, `Size: ${count(Buffer.byteLength(before), 'byte')} before, ${count(Buffer.byteLength(after), 'byte')} after`,
    ...(complete ? ['The complete new text:', ...revealed(after).split('\n').map((line) => `│ ${line}`.trimEnd())] : ['Changes, "-" goes and "+" is new:', ...shortDiff(compareLines(revealed(before), revealed(after)), 3)]),
  ])];
}

export function categoryPreview(account: AccountName, source: SourceMessage, now: string, next: string | null): ChatMessage {
  return [code([
    'SET THE CATEGORY of a message, only in Mailtrix. You can undo this with "reset".', accountLine(account), ...mailLines(source), `Category now: ${now}`,
    `New category: ${next ?? 'none of your own; the one that the model or a rule found counts again'}`,
  ])];
}

export interface SubscriptionName { name: string; sender: string | null }
export function sectionPreview(account: AccountName, { name, sender }: SubscriptionName, now: string, next: string | null): ChatMessage {
  return [code([
    'SET THE DIGEST SECTION of a subscription, for all of its mail and not only for one message. You can undo this.', accountLine(account), 'Subscription:', quotedLine(name),
    ...(sender === null ? [] : ['Sender:', quotedLine(sender)]), 'Section now:', quotedLine(now), 'New section:', quotedLine(next ?? 'none'),
  ])];
}

const RULE_HEADS = {
  rule_add: 'ADD A RULE for new mail of this account. It will be enabled.', rule_enable: 'ENABLE A RULE', rule_disable: 'DISABLE A RULE. It stays in the list.', rule_remove: 'REMOVE A RULE for good. This cannot be undone.',
} as const;
export function rulePreview(account: AccountName, kind: keyof typeof RULE_HEADS, rule: { id: number | null; name: string; match: RuleMatch; action: RuleAction }, acts: string | null): ChatMessage {
  return [code([
    RULE_HEADS[kind], accountLine(account), ...(acts === null ? [] : [acts]), ...(rule.id === null ? [] : [`Number: ${rule.id}`]), 'Name:', exactLine(rule.name),
    'For mail with:', exactLine(JSON.stringify(rule.match)), 'It does:', exactLine(JSON.stringify(rule.action)),
  ])];
}
