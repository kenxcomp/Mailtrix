import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { NOTICE_TOPICS, type NoticeTopic } from '../domain/contracts/writes.ts';
import { dueTime } from '../domain/deadline.ts';
import { coversAccount } from './channel-store.ts';
import type { Owner, Writer } from './writer.ts';

/** `messages`: the newest ones. Nothing here is text from mail. */
export interface NoticeFacts { count: number; messages: number[] }

/** Audit rows ?2 < id of account ?1 that a topic counts. They belong to a row that still exists: the id of a removed account can be used again. */
const QUARANTINES = (states: string) => `SELECT l.id, o.message_id FROM audit_log l JOIN operations o ON o.id = json_extract(l.detail_json, '$.operation') AND o.account_id = l.account_id
  WHERE l.id > ?2 AND l.account_id = ?1 AND l.event = 'operation.finished' AND o.kind = 'quarantine' AND o.state IN (${states}) AND json_extract(l.detail_json, '$.late') IS NULL`;
const COUNTED: Record<NoticeTopic, string> = {
  quarantined: QUARANTINES("'done'"),
  quarantine_failed: QUARANTINES("'failed','unknown'"),
  // The user is looking at those that a chat shows.
  approval_waiting: `SELECT l.id, NULL AS message_id FROM audit_log l JOIN approval_requests q ON q.id = l.approval_id AND q.account_id = l.account_id
    WHERE l.id > ?2 AND l.account_id = ?1 AND l.event = 'approval.requested' AND q.expires_at > ?3 AND NOT EXISTS (SELECT 1 FROM approval_decisions d WHERE d.request_id = q.id)
    AND NOT EXISTS (SELECT 1 FROM chat_confirmation_requests r JOIN chat_confirmations c ON c.id = r.confirmation_id WHERE r.request_id = q.id AND c.state IN ('preparing','waiting','accepted'))`,
};

/** Looks for what the user should hear about one account (plan 3, section 6.8). */
export class NoticeSearch {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #owner: Owner;
  readonly #now: () => number;
  /** Up to here the log holds nothing for a topic. Only spares reading it again: the log is append-only. */
  readonly #nothingUntil = new Map<NoticeTopic, number>();
  /** When the last search began. */
  #lookedAt = 0;
  constructor(db: DatabaseSync, writer: Writer, owner: Owner, now: () => number) { this.#db = db; this.#writer = writer; this.#owner = owner; this.#now = now; }

  /** True if there is something new to deliver. */
  async run(): Promise<boolean> {
    let found = false;
    this.#lookedAt = this.#now();
    // The write lock is taken only if there is something to store.
    for (const topic of NOTICE_TOPICS) if (this.#search(topic)) found = (await this.#writer.run(this.#owner, () => this.#store(topic))) || found;
    return found;
  }

  /** The end of the next pause that the last search met or began, because what came during it is counted then. Null without one. */
  nextDue(): number | null {
    const now = this.#now();
    const ends = NOTICE_TOPICS.map((topic) => this.#cursor(topic, now).pausedUntil).filter((end) => end > this.#lookedAt);
    return ends.length === 0 ? null : Math.min(...ends);
  }

  #cursor(topic: NoticeTopic, now: number): { upto: number; pausedUntil: number } {
    const row = this.#db.prepare('SELECT upto, at FROM notice_cursors WHERE account_id = ? AND topic = ?').get(this.#owner.id, topic);
    return row ? { upto: Number(row['upto']), pausedUntil: dueTime(Number(row['at']) + LIMITS.noticeIntervalMs, now, now + LIMITS.noticeIntervalMs) } : { upto: 0, pausedUntil: 0 };
  }

  #search(topic: NoticeTopic): { facts: NoticeFacts; upto: number } | null {
    const now = this.#now();
    const { upto, pausedUntil } = this.#cursor(topic, now);
    if (pausedUntil > now) return null;
    const newest = Number(this.#db.prepare('SELECT coalesce(max(id), 0) AS id FROM audit_log').get()!['id']);
    const from = Math.max(upto, this.#nothingUntil.get(topic) ?? 0);
    if (newest <= from) return null;
    const rows = this.#db.prepare(`${COUNTED[topic]} ORDER BY l.id DESC`).all(...(topic === 'approval_waiting' ? [this.#owner.id, from, now] : [this.#owner.id, from]));
    if (rows.length === 0) { this.#nothingUntil.set(topic, newest); return null; }
    const messages = rows.slice(0, LIMITS.noticeIdsMax).flatMap((row) => (row['message_id'] === null ? [] : [Number(row['message_id'])]));
    return { facts: { count: rows.length, messages }, upto: Number(rows[0]!['id']) };
  }

  /** The rows for all channels and the cursor in one transaction, also without any channel. */
  #store(topic: NoticeTopic): boolean {
    const found = this.#search(topic);
    if (!found) return false;
    const now = this.#now();
    const { id } = this.#owner;
    this.#db.prepare(`INSERT INTO notifications (dedup_key, account_id, kind, severity, channel, state, topic, topic_json, created_at)
      SELECT :key || c.id, :account, 'system', 'important', c.id, 'pending', :topic, :facts, :now FROM notifier_channels c WHERE ${coversAccount(':account')} ORDER BY c.id`)
      .run({ key: `topic:${topic}:${id}:${found.upto}:`, account: id, topic, facts: JSON.stringify(found.facts), now });
    this.#db.prepare(`INSERT INTO notice_cursors (account_id, topic, upto, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (account_id, topic) DO UPDATE SET upto = excluded.upto, at = excluded.at`).run(id, topic, found.upto, now);
    return true;
  }
}
