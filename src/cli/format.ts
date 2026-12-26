import { singleLine, unwrap } from '../content/boundary.ts';
import type { MessageRow, ToolResult } from '../domain/contracts/schemas.ts';
import type { WrappedText } from '../domain/text.ts';

/** Text for a terminal. Mail text is sanitized, so it cannot send control sequences. */

const MAX_LINE = 1000;

/** One line of plain text from a wrapped field. */
export function plain(wrapped: string | null): string {
  return wrapped === null ? '' : singleLine(unwrap(wrapped as WrappedText), MAX_LINE);
}

/** The same for a text that is not wrapped, such as the name of a folder. */
export const plainLine = (text: string): string => singleLine(text, MAX_LINE);

export function time(at: number): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function sender({ name, address }: MessageRow['from']): string {
  return name === null ? plain(address) || '(unknown sender)' : `${plain(name)} <${plain(address)}>`;
}

export function messageText(row: MessageRow): string {
  const facts = [row.unread ? 'unread' : 'read', row.severity ?? 'not triaged', row.category, row.security.level === 'none' ? null : `security: ${row.security.level} (${row.security.codes.join(', ')})`];
  return [
    `[${row.id}] ${time(row.received_at)}  ${plain(row.subject) || '(no subject)'}`,
    `  From: ${sender(row.from)}`,
    `  Account: ${row.account_id}  Thread: ${row.thread_id}  ${facts.filter(Boolean).join(', ')}`,
    ...(row.summary === null ? [] : [`  ${plain(row.summary)}`]),
  ].join('\n');
}

export function messagesText({ messages, next_cursor: next }: ToolResult<'list_unread'>): string {
  if (messages.length === 0) return 'No messages.';
  return [...messages.map(messageText), ...(next === null ? [] : [`More: --cursor ${next}`])].join('\n\n');
}

export function threadText(thread: ToolResult<'get_thread'>): string {
  const messages = thread.messages.map((message) => {
    const attachments = message.attachments.map((a) => `  Attachment: ${plain(a.name) || '(no name)'} (${plain(a.type) || 'unknown type'}${a.size === null ? '' : `, ${a.size} bytes`})`);
    if (message.omitted_attachments > 0) attachments.push(`  ${message.omitted_attachments} more attachments not shown`);
    return [messageText(message), ...attachments, '', unwrap(message.body as WrappedText)].join('\n');
  });
  if (thread.truncated) messages.push(`Shortened: ${thread.omitted_messages} older messages and ${thread.omitted_chars} characters left out. Use --max-tokens for more.`);
  return messages.join('\n\n');
}

type Subscription = ToolResult<'list_subscriptions'>['subscriptions'][number];
const subscriptionName = (s: Pick<Subscription, 'display_name' | 'sender_address' | 'list_key'>) => plain(s.display_name) || plain(s.sender_address) || plain(s.list_key);

export function subscriptionsText({ subscriptions, next_cursor: next }: ToolResult<'list_subscriptions'>): string {
  if (subscriptions.length === 0) return 'No newsletters or mailing lists.';
  const rows = table([
    ['ID', 'ACCOUNT', 'SECTION', 'MESSAGES', 'LAST MESSAGE', 'NAME'],
    ...subscriptions.map((s) => [s.id, s.account_id, s.section?.id ?? '-', s.message_count, time(s.last_seen_at), subscriptionName(s)]),
  ]);
  return next === null ? rows : `${rows}\n\nMore: --cursor ${next}`;
}

export function digestText({ date, subscriptions }: ToolResult<'get_digest'>): string {
  if (subscriptions.length === 0) return `No newsletters on ${date}.`;
  return [`Newsletters on ${date}`, ...subscriptions.map((s) => [
    `${subscriptionName(s)} (${s.message_count}, account ${s.account_id}${s.section === null ? '' : `, section ${singleLine(s.section.title, MAX_LINE)}`})`,
    ...s.messages.map((m) => `  [${m.id}] ${time(m.received_at)}  ${plain(m.subject) || '(no subject)'}`),
  ].join('\n'))].join('\n\n');
}

/** Columns. Every cell becomes one sanitized line. */
export function table(rows: (string | number)[][]): string {
  const text = rows.map((row) => row.map((cell) => singleLine(String(cell), MAX_LINE)));
  const widths = (text[0] ?? []).map((_, column) => Math.max(...text.map((row) => row[column]!.length)));
  return text.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join('  ')).join('\n');
}
