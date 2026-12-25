import type { DatabaseSync } from 'node:sqlite';
import { estimateTokens, wrapTruncated } from '../../content/boundary.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { ToolResult } from '../../domain/contracts/schemas.ts';
import { IS_VISIBLE } from '../../storage/visibility.ts';
import { FIELD_LIMITS, MESSAGE_COLUMNS, MESSAGE_TABLES, NEWEST_FIRST, toMessageRow, wrapNullable, type SqlRow } from './rows.ts';

type Thread = ToolResult<'get_thread'>;
type Message = Thread['messages'][number];
type Attachment = Message['attachments'][number];
interface Content { row: SqlRow; body: string; attachments: Attachment[]; attachmentCount: number }

/**
 * The visible messages of one thread, newest first, as many as fit into `maxTokens`. The estimate always
 * covers the complete result text. Null when nothing is visible.
 */
export function readThread(db: DatabaseSync, threadId: number, options: { maxTokens: number; includeQuoted: boolean }): Thread | null {
  const ids = db.prepare(`SELECT m.id FROM messages m WHERE m.thread_id = ? AND ${IS_VISIBLE} ORDER BY ${NEWEST_FIRST}`).all(threadId).map((r) => Number(r['id']));
  if (ids.length === 0) return null;
  const newest = readContent(db, ids[0]!, options.includeQuoted);
  const build = (messages: Message[], cut: { chars: number; any: boolean } = { chars: 0, any: false }): Thread => ({
    thread_id: String(threadId), account_id: String(newest.row['account_id']), messages,
    truncated: cut.any || messages.length < ids.length, omitted_messages: ids.length - messages.length, omitted_chars: cut.chars,
  });
  const fits = (thread: Thread) => estimateTokens(JSON.stringify(thread)) <= options.maxTokens;

  let result = build([complete(newest)]);
  if (!fits(result)) return shorten(newest, (message, chars) => build([message], { chars, any: true }), fits);
  for (const id of ids.slice(1)) {
    const longer = build([...result.messages, complete(readContent(db, id, options.includeQuoted))]);
    if (!fits(longer)) break;
    result = longer;
  }
  return result;
}

function readContent(db: DatabaseSync, id: number, includeQuoted: boolean): Content {
  const row = db.prepare(`SELECT ${MESSAGE_COLUMNS}, m.body_text, m.body_main, (SELECT count(*) FROM attachments t WHERE t.message_id = m.id) AS attachment_count
    FROM ${MESSAGE_TABLES} WHERE m.id = ?`).get(id)!;
  const attachments = db.prepare('SELECT filename, mime_type, size FROM attachments WHERE message_id = ? ORDER BY position LIMIT ?').all(id, LIMITS.outAttachmentsPerMessage)
    .map((a) => ({ name: wrapNullable(a['filename'], LIMITS.outAttachmentName), type: wrapNullable(a['mime_type'], LIMITS.outName), size: a['size'] as number | null }));
  return { row, body: String(row[includeQuoted ? 'body_text' : 'body_main']), attachments, attachmentCount: Number(row['attachment_count']) };
}

function complete(content: Content): Message { return toMessage(content, Infinity, content.attachments.length, FIELD_LIMITS).message; }

function toMessage({ row, body, attachments, attachmentCount }: Content, bodyChars: number, kept: number, limits: typeof FIELD_LIMITS): { message: Message; omittedChars: number } {
  const { text, omittedChars } = wrapTruncated(body, bodyChars);
  return { message: { ...toMessageRow(row, limits), body: text, attachments: attachments.slice(0, kept), omitted_attachments: attachmentCount - kept }, omittedChars };
}

/**
 * Cuts the body first, then leaves out attachments. A message whose fields are all at their limit in
 * Chinese still exceeds the smallest budget, so the fields themselves are shortened last.
 */
function shorten(content: Content, build: (message: Message, omittedChars: number) => Thread, fits: (thread: Thread) => boolean): Thread {
  const attempt = (bodyChars: number, kept: number, limits: typeof FIELD_LIMITS) => {
    const { message, omittedChars } = toMessage(content, bodyChars, kept, limits);
    return build(message, omittedChars);
  };
  const limits = { ...FIELD_LIMITS };
  const kept = largest(content.attachments.length, (n) => fits(attempt(0, n, limits)));
  if (kept === null) {
    for (const field of ['summary', 'address', 'name', 'subject'] as const) {
      const chars = largest(limits[field], (n) => fits(attempt(0, 0, { ...limits, [field]: n })));
      limits[field] = chars ?? 0;
      if (chars !== null) break;
    }
  }
  // An escaped character is never shorter than one token part, so three per token is the most that can fit.
  const bodyChars = largest(LIMITS.threadTokensMax * 3, (n) => fits(attempt(n, kept ?? 0, limits))) ?? 0;
  return attempt(bodyChars, kept ?? 0, limits);
}

/** The largest whole number up to `max` that passes, when smaller numbers pass more easily. Null when not even 0 does. */
function largest(max: number, passes: (n: number) => boolean): number | null {
  if (!passes(0)) return null;
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (passes(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}
