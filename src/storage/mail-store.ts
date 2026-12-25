import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import type { MessageMeta, ParsedMessage, SecuritySignals } from '../domain/types.ts';
import { insertMessage } from './messages.ts';
import { IS_VISIBLE_IN_MAILBOX } from './visibility.ts';
import type { Owner, Writer } from './writer.ts';

const LIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** One `UIDVALIDITY` value of a mailbox and its cursor. */
export interface Epoch {
  id: number; mailboxId: number; uidValidity: string; lastUid: number; backfillThrough: number;
  since: number; state: 'building' | 'active';
}
export interface NewEpoch { uidValidity: string; lastUid: number; backfillThrough: number; since: number }

/** `message` is null for a UID that is confirmed absent or outside the backfill window. */
export interface BatchItem {
  uid: number;
  message: { contentKey: string; meta: MessageMeta; parsed: ParsedMessage; inReplyTo: string | null; security: SecuritySignals } | null;
}

/** All reads and writes of the sync engine. Every write is one transaction bound to the account's generation. */
export class MailStore {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  constructor(db: DatabaseSync, writer: Writer) { this.#db = db; this.#writer = writer; }

  mailboxes(accountId: string): { id: number; path: string }[] {
    return this.#db.prepare('SELECT id, path FROM mailboxes WHERE account_id = ? ORDER BY id').all(accountId)
      .map((r) => ({ id: Number(r['id']), path: String(r['path']) }));
  }

  currentEpoch(mailboxId: number): Epoch | null {
    const row = this.#db.prepare('SELECT e.* FROM mailboxes b JOIN mailbox_epochs e ON e.id = b.current_epoch_id WHERE b.id = ?').get(mailboxId);
    return row ? toEpoch(row) : null;
  }

  hasActiveEpoch(mailboxId: number): boolean {
    return this.#db.prepare("SELECT 1 FROM mailbox_epochs WHERE mailbox_id = ? AND state = 'active'").get(mailboxId) !== undefined;
  }

  /** Receive time of the oldest message that is visible through this mailbox. */
  oldestVisible(mailboxId: number): number | null {
    const row = this.#db.prepare(`SELECT min(m.received_at) AS at FROM messages m
      WHERE m.id IN (SELECT l.message_id FROM message_locations l JOIN mailbox_epochs e ON e.id = l.epoch_id WHERE e.mailbox_id = ?)
        AND ${IS_VISIBLE_IN_MAILBOX}`).get(mailboxId, mailboxId);
    return (row?.['at'] ?? null) as number | null;
  }

  /** Stores the epoch as `building` and makes it current. Every bound is fixed here. */
  startEpoch(owner: Owner, mailboxId: number, epoch: NewEpoch, now: number): Promise<Epoch> {
    return this.#writer.run(owner, () => {
      const mailbox = this.#db.prepare('SELECT last_success_at FROM mailboxes WHERE id = ?').get(mailboxId);
      if (!mailbox) throw mailboxGone();
      const reference = (mailbox['last_success_at'] ?? now) as number;
      const id = Number(this.#db.prepare(`INSERT INTO mailbox_epochs
          (mailbox_id, uid_validity, last_uid, backfill_through, since, live_after, is_first, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'building', ?)`).run(
        mailboxId, epoch.uidValidity, epoch.lastUid, epoch.backfillThrough, epoch.since, reference - LIVE_WINDOW_MS,
        this.hasActiveEpoch(mailboxId) ? 0 : 1, now,
      ).lastInsertRowid);
      this.#db.prepare('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(id, mailboxId);
      return this.#epoch(id);
    });
  }

  /** The server went back to a `UIDVALIDITY` that is still stored: its cursor is valid, unfinished newer epochs are not needed. */
  resumeEpoch(owner: Owner, mailboxId: number, uidValidity: string): Promise<Epoch | null> {
    return this.#writer.run(owner, () => {
      const row = this.#db.prepare('SELECT id FROM mailbox_epochs WHERE mailbox_id = ? AND uid_validity = ? ORDER BY id DESC').get(mailboxId, uidValidity);
      if (!row) return null;
      const id = Number(row['id']);
      this.#db.prepare('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(id, mailboxId);
      this.#db.prepare('DELETE FROM mailbox_epochs WHERE mailbox_id = ? AND id > ?').run(mailboxId, id);
      return this.#epoch(id);
    });
  }

  /** Ends the backfill: the epoch becomes active and replaces every older one. */
  activateEpoch(owner: Owner, epoch: Epoch): Promise<Epoch> {
    return this.#writer.run(owner, () => {
      this.#epoch(epoch.id);
      this.#db.prepare("UPDATE mailbox_epochs SET state = 'active', last_uid = max(last_uid, backfill_through) WHERE id = ?").run(epoch.id);
      this.#db.prepare('DELETE FROM mailbox_epochs WHERE mailbox_id = ? AND id < ?').run(epoch.mailboxId, epoch.id);
      return this.#epoch(epoch.id);
    });
  }

  /** Stores a batch and moves the cursor to its last UID. Returns how many messages were new. Idempotent. */
  commitBatch(owner: Owner, epoch: Epoch, items: BatchItem[]): Promise<number> {
    return this.#writer.run(owner, () => {
      this.#epoch(epoch.id);
      const bounds = this.#db.prepare('SELECT is_first, backfill_through, live_after FROM mailbox_epochs WHERE id = ?').get(epoch.id)!;
      const location = this.#db.prepare(`INSERT INTO message_locations (epoch_id, uid, message_id, seen, flagged) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (epoch_id, uid) DO UPDATE SET seen = excluded.seen, flagged = excluded.flagged, removed_at = NULL`);
      const settled = this.#db.prepare('DELETE FROM uid_failures WHERE epoch_id = ? AND uid = ?');
      let added = 0;
      for (const { uid, message } of items) {
        settled.run(epoch.id, uid);
        if (!message) continue;
        const receivedAt = message.meta.receivedAt.getTime();
        const old = (bounds['is_first'] === 1 && uid <= Number(bounds['backfill_through'])) || receivedAt < Number(bounds['live_after']);
        const stored = insertMessage(this.#db, owner.id, {
          contentKey: message.contentKey, receivedAt, size: message.meta.size, origin: old ? 'backfill' : 'live',
          parsed: message.parsed, inReplyTo: message.inReplyTo, security: message.security,
        });
        if (stored.isNew) added += 1;
        location.run(epoch.id, uid, stored.id, message.meta.seen ? 1 : 0, message.meta.flagged ? 1 : 0);
      }
      const cursor = items.at(-1)?.uid ?? epoch.lastUid;
      this.#db.prepare('UPDATE mailbox_epochs SET last_uid = max(last_uid, ?) WHERE id = ?').run(cursor, epoch.id);
      return added;
    });
  }

  /** UIDs that could not be fetched. 0 means only seen inside a batch so far. */
  failures(epochId: number): Map<number, number> {
    return new Map(this.#db.prepare('SELECT uid, failures FROM uid_failures WHERE epoch_id = ?').all(epochId)
      .map((r) => [Number(r['uid']), Number(r['failures'])]));
  }

  recordFetchFailure(owner: Owner, epochId: number, uid: number, counts: boolean): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#db.prepare(`INSERT INTO uid_failures (epoch_id, uid, failures) VALUES (?, ?, ?)
        ON CONFLICT (epoch_id, uid) DO UPDATE SET failures = failures + excluded.failures`).run(epochId, uid, counts ? 1 : 0);
    });
  }

  /** All locations of the epoch, removed ones included. */
  trackedUids(epochId: number): number[] {
    return this.#db.prepare('SELECT uid FROM message_locations WHERE epoch_id = ? ORDER BY uid').all(epochId).map((r) => Number(r['uid']));
  }

  /** Applies a complete search over the tracked range: what it lists exists, everything else is gone. */
  applyExistence(owner: Owner, epochId: number, listed: ReadonlySet<number>, now: number): Promise<void> {
    return this.#writer.run(owner, () => {
      const remove = this.#db.prepare('UPDATE message_locations SET removed_at = ? WHERE epoch_id = ? AND uid = ?');
      for (const row of this.#db.prepare('SELECT uid, removed_at FROM message_locations WHERE epoch_id = ?').all(epochId)) {
        const uid = Number(row['uid']);
        const present = listed.has(uid);
        if (present === (row['removed_at'] === null)) continue;
        remove.run(present ? null : now, epochId, uid);
      }
    });
  }

  applyFlags(owner: Owner, epochId: number, rows: Iterable<MessageMeta>): Promise<void> {
    return this.#writer.run(owner, () => {
      const update = this.#db.prepare('UPDATE message_locations SET seen = ?, flagged = ? WHERE epoch_id = ? AND uid = ? AND (seen <> ? OR flagged <> ?)');
      for (const row of rows) {
        const seen = row.seen ? 1 : 0;
        const flagged = row.flagged ? 1 : 0;
        update.run(seen, flagged, epochId, row.uid, seen, flagged);
      }
    });
  }

  /** The mailbox is fully caught up and reconciled. */
  mailboxSucceeded(owner: Owner, mailboxId: number, epochId: number, now: number): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#db.prepare('UPDATE mailboxes SET error_code = NULL, last_success_at = ? WHERE id = ?').run(now, mailboxId);
      this.#db.prepare('UPDATE mailbox_epochs SET live_after = ? WHERE id = ?').run(now - LIVE_WINDOW_MS, epochId);
    });
  }

  mailboxFailed(owner: Owner, mailboxId: number, code: string): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#db.prepare('UPDATE mailboxes SET error_code = ? WHERE id = ?').run(code, mailboxId);
    });
  }

  /** Throws when the mailbox was removed from the account meanwhile. */
  #epoch(id: number): Epoch {
    const row = this.#db.prepare('SELECT * FROM mailbox_epochs WHERE id = ?').get(id);
    if (!row) throw mailboxGone();
    return toEpoch(row);
  }
}

/** Not `mailbox_missing`, which means that the server reported it. The next cycle no longer lists this mailbox. */
function mailboxGone(): MailtrixError { return new MailtrixError('not_found', 'the mailbox is no longer part of the account'); }

function toEpoch(row: Record<string, unknown>): Epoch {
  return {
    id: Number(row['id']), mailboxId: Number(row['mailbox_id']), uidValidity: String(row['uid_validity']),
    lastUid: Number(row['last_uid']), backfillThrough: Number(row['backfill_through']), since: Number(row['since']),
    state: row['state'] as Epoch['state'],
  };
}
