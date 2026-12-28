import { createHash } from 'node:crypto';
import type { SourceMessage } from '../compose/source.ts';
import { revealedLine, sanitize, singleLine, unseenPlaces } from '../content/boundary.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { KenotexContent, MessageContent, Recipient, RemoteTarget, Warning } from '../domain/contracts/write-schemas.ts';
import type { ApprovalAction, ApprovalState, RecipientOrigin, RequestActor, WarningCode } from '../domain/contracts/writes.ts';
import type { RequestContent } from './content.ts';

/** Marks every line that holds text from mail, a model, an agent or a server. The caller repeats it where it wraps a line. */
export const QUOTE_MARK = '│ ';
/** Such text on lines of its own, without anything that a terminal would obey. */
const quoted = (text: string): string => sanitize(text).split('\n').map((line) => `${QUOTE_MARK}${line}`).join('\n');
/** For text to read, such as the subject of a mail that came in: cleaned, so different ones can look the same. */
export const quotedLine = (text: string): string => `${QUOTE_MARK}${singleLine(text, Number.MAX_SAFE_INTEGER)}`;
/** For every value that takes effect as it stands once the user confirms, in each preview: different ones never look the same. */
export const exactLine = (text: string): string => `${QUOTE_MARK}${revealedLine(text)}`;

/** The text of a message is shown as it is sent, so this names what nobody can see in it. */
export function unseenLines(text: string): string[] { const places = unseenPlaces(text); return places === '' ? [] : [`Not visible in it (line:column): ${places}`]; }

export const ACTIONS: Record<ApprovalAction, { what: string; undo: string }> = {
  send: { what: 'SEND a message', undo: 'This cannot be undone.' },
  forward: { what: 'FORWARD a message', undo: 'This cannot be undone.' },
  delete: { what: 'DELETE a message (move it to the trash)', undo: 'You can undo this in the mailbox while the message is in the trash.' },
  label: { what: 'LABEL a message', undo: 'You can undo this in the mailbox.' },
  archive: { what: 'ARCHIVE a message', undo: 'You can undo this in the mailbox.' },
  quarantine: { what: 'QUARANTINE a message (move it to Junk)', undo: 'You can undo this in the mailbox.' },
  move: { what: 'MOVE a message to another folder', undo: 'You can undo this in the mailbox.' },
  kenotex_todo: { what: 'CREATE A TODO in Kenotex', undo: 'You can undo this in Kenotex.' },
  kenotex_event: { what: 'CREATE AN EVENT in Kenotex', undo: 'You can undo this in Kenotex.' },
};
export const ERASE = { what: 'ERASE a message for good', undo: 'This cannot be undone.' };
const ACTORS: Record<RequestActor, string> = { cli: 'you, on the command line', mcp: 'an agent, over MCP', daemon: 'Mailtrix, in the background', chat: 'you, in a chat' };
export const ORIGINS: Record<RecipientOrigin, string> = {
  sender: 'sender of the original', original: 'in To or Cc of the original', user: 'named by you', agent: 'named by an agent', rule: 'named by a rule',
};
export const WARNINGS: Record<WarningCode, string> = {
  reply_to_mismatch: 'The original asks for answers to an address other than its sender:',
  reply_to_unknown: 'The original was stored by an earlier version. It is not known whether it asks for answers to another address.',
  address_skipped: 'Addresses of the original that Mailtrix cannot write to were left out. Number:',
  new_recipient: 'These recipients do not appear in the original:',
  external_domain: 'These recipients are outside your own domain:',
  lookalike_address: 'These addresses look like another one, but are different:',
  risky_source: 'The original looks dangerous. See its security level.',
  agent_text: 'An agent wrote this text.',
  model_text: 'A model wrote this text.',
  raw_notes: 'The text is the notes themselves, because no model wrote them out.',
  new_links: 'The text has links that are not in the original:',
  attachments_omitted: 'Attachments of the original are not included.',
  misleading_link: 'These links show another address than the one that they open:',
  attachment_dangerous: 'These files can run as a program:',
  attachment_disguised: 'The names of these files hide what they are:',
  attachment_macro: 'These documents can contain macros:',
};

export interface PreviewFacts {
  request: RequestContent;
  id: string; account: { id: string; address: string }; actor: RequestActor; state: ApprovalState; createdAt: number; expiresAt: number;
  source: SourceMessage | null; warnings: readonly Warning[]; payloadSha256: string;
}

/** Everything that will be done, and directly above the end once more all that matters except the text. */
export function previewText(facts: PreviewFacts): string {
  const { request, account, source, warnings } = facts;
  const { what, undo } = request.action === 'delete' && request.content.permanent ? ERASE : ACTIONS[request.action];
  const about = `${what}. ${undo}`;
  const effect = effectOf(request);
  return [
    about,
    `Account: ${account.id} (${account.address})`,
    `Asked by: ${ACTORS[facts.actor]}, ${time(facts.createdAt)}`,
    `Valid until: ${time(facts.expiresAt)}   State: ${facts.state}`,
    ...(source ? ['', ...originalOf(source, request)] : []),
    '', ...effect.lines, ...(effect.text === null ? [] : ['', `${effect.textName}:`, quoted(effect.text)]),
    '', '=== CHECK BEFORE YOU APPROVE ===',
    about,
    `Account: ${account.id} (${account.address})`,
    ...effect.lines,
    ...(warnings.length === 0 ? ['Warnings: none'] : [`Warnings: ${warnings.length}`, ...warnings.flatMap(({ code, values }) => [`! ${WARNINGS[code]} (${code})`, ...values.map(quotedLine)])]),
    ...(effect.text === null ? [] : [`${effect.textName}: ${count(effect.text.split('\n').length, 'line')}, ${count([...effect.text].length, 'character')}. It is shown in full above.`, ...unseenLines(effect.text)]),
    `Request: ${facts.id}`,
    `Hash: ${facts.payloadSha256}`,
  ].join('\n');
}

/** Shown above the place where the answer is typed. */
export const CODE_QUESTION = `Type the first ${LIMITS.approvalCodeChars} characters of the hash to approve, anything else to stop: `;

export const time = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
export const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

function originalOf(source: SourceMessage, { action }: RequestContent): string[] {
  const { level, codes } = source.security;
  const sender = [source.fromName, source.fromAddress === null ? null : `<${source.fromAddress}>`].filter((part) => part).join(' ');
  return [
    `${action === 'send' || action === 'forward' ? 'Original message' : 'Message'}: ${source.id}, received ${time(source.receivedAt)}`, `Security level: ${level}${codes.length > 0 ? ` (${codes.join(', ')})` : ''}`,
    'From:', quotedLine(sender || '(unknown)'), 'Subject:', quotedLine(source.subject), ...(source.sentAt === null ? [] : [`Date in the message: ${time(source.sentAt)}`]),
  ];
}

interface Effect { lines: string[]; text: string | null; textName: string }

function effectOf(request: RequestContent): Effect {
  switch (request.action) {
    case 'send': case 'forward': return messageEffect(request.content, request.subject ?? '', request.recipients);
    case 'kenotex_todo': case 'kenotex_event': return kenotexEffect(request.action, request.content);
    case 'label': return moveEffect(request.content, ['Label to add:', exactLine(request.content.label)]);
    case 'delete': return moveEffect(request.content, request.content.permanent ? ['Then it is erased for good, not moved to the trash.'] : goesTo(request.content.target, 'the trash'));
    case 'archive': return moveEffect(request.content, goesTo(request.content.target, 'the archive'));
    case 'quarantine': return moveEffect(request.content, goesTo(request.content.target, 'Junk'));
    case 'move': return moveEffect(request.content, goesTo(request.content.target, 'the folder'));
  }
}

function messageEffect(content: MessageContent, subject: string, recipients: readonly Recipient[]): Effect {
  return {
    lines: [
      `From: ${content.from}`, `Recipients: ${recipients.length}`,
      ...recipients.map(({ address, field, origin }) => `${QUOTE_MARK}${field === 'to' ? 'To' : 'Cc'}: ${address} (${ORIGINS[origin]})`),
      'Subject:', exactLine(subject), ...bodyOf(content), ...filesOf(content), ...sentCopy(content),
    ],
    text: content.text, textName: 'Text',
  };
}

function bodyOf({ body_format = 'plain', html = null }: MessageContent): string[] {
  if (body_format === 'plain' || html === null) return ['Format: plain text'];
  return [
    'Format: Markdown, sent as HTML and as plain text', `HTML part: ${count(Buffer.byteLength(html), 'byte')}, SHA-256 ${createHash('sha256').update(html).digest('hex')}`,
    'The text shown is the plain part. "mailtrix approval show <id> --html" prints the HTML part.',
  ];
}

function filesOf({ attachments = [] }: MessageContent): string[] {
  if (attachments.length === 0) return ['Attachments: none'];
  return [`Attachments: ${attachments.length}`, ...attachments.flatMap(({ filename, mime_type, size, sha256 }) => [exactLine(filename), `  ${mime_type}, ${count(size, 'byte')}, SHA-256 ${sha256}`])];
}

function sentCopy({ sent_copy, sent_folder }: MessageContent): string[] {
  if (sent_copy === 'provider') return [];
  if (sent_copy === 'server') return ['Copy in Sent: left to the mail server'];
  return sent_folder === null ? ['Copy in Sent: none, because no Sent folder is known. Set one with "mailtrix account set-folder".'] : ['Copy in Sent goes to the folder:', exactLine(sent_folder)];
}

function moveEffect({ target, mailboxes }: { target: RemoteTarget; mailboxes: string[] }, lines: string[]): Effect {
  const changed = target.provider === 'imap' ? target.locations.map(({ mailbox }) => mailbox) : mailboxes;
  return { lines: [...(changed.length > 0 ? ['The message is in:', ...changed.map(exactLine)] : ['The message is in no mailbox where this would change anything.']), ...lines], text: null, textName: '' };
}

const goesTo = (target: RemoteTarget, name: string): string[] =>
  (target.provider === 'imap' && target.destination !== null ? ['It leaves these and goes to the folder:', exactLine(target.destination)] : [`It goes to ${name} of the provider.`]);

function kenotexEffect(action: 'kenotex_todo' | 'kenotex_event', content: KenotexContent): Effect {
  const dates = action === 'kenotex_todo' ? [`Deadline: ${content.deadline ?? 'none'}`] : [`Start: ${content.start}`, `End: ${content.end}`];
  return {
    lines: ['Title:', exactLine(content.title), ...dates, 'Kenotex identity:', exactLine(content.identity), ...(content.category ? ['Category:', exactLine(`${content.category.name} (${content.category.id})`)] : [])],
    text: content.description, textName: 'Description',
  };
}
