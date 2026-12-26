import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import type { FeedItem, FeedState, ParsedMessage, SecuritySignals } from '../domain/types.ts';
import { insertMessage } from './messages.ts';
import { oldestVisible } from './visibility.ts';
import type { Owner, Writer } from './writer.ts';

type Row = Record<string, SQLOutputValue>;
type ItemState = 'check' | 'pending' | 'stored' | 'absent' | 'skipped';
interface Epoch {
  id: number; mailboxId: number; remoteMailboxId: string; cursor: string; since: number; liveAfter: number;
  first: boolean; round: number; listing: 'reading' | 'choosing' | 'done';
}
interface Item { remoteId: string; state: ItemState; receivedAt: number | null; failures: number; position: number | null }
interface Content { parsed: ParsedMessage; inReplyTo: string | null; security: SecuritySignals }

/** Old mail of a first listing: it waits until the newest ones are chosen. `e` is the epoch, `i` the item. */
const WAITS_FOR_CHOICE = "(e.is_first = 1 AND e.listing <> 'done' AND i.received_at < e.live_after)";
const CURRENT_EPOCHS = 'mailboxes b JOIN mailbox_epochs e ON e.id = b.current_epoch_id AND e.cursor IS NOT NULL';

/**
 * Cursors and `remote_items` of accounts with a change feed (plan 2, section 6.4). An item is a message in one mailbox.
 * Its `uid` is a local number that links it to `message_locations`, so everything that reads mail needs no knowledge of feeds.
 */
export class FeedStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  /** Content keys are `<prefix>:<message id>`. */
  readonly #prefix: string;
  readonly #statements = new Map<string, StatementSync>();
  constructor(db: DatabaseSync, writer: Writer, prefix: string) { this.#db = db; this.#writer = writer; this.#prefix = prefix; }

  #sql(text: string): StatementSync {
    let statement = this.#statements.get(text);
    if (!statement) this.#statements.set(text, statement = this.#db.prepare(text));
    return statement;
  }

  mailboxes(accountId: string): { id: number; path: string; lastSuccessAt: number | null }[] {
    return this.#sql('SELECT id, path, last_success_at FROM mailboxes WHERE account_id = ? ORDER BY id').all(accountId)
      .map((r) => ({ id: Number(r['id']), path: String(r['path']), lastSuccessAt: r['last_success_at'] as number | null }));
  }

  epoch(mailboxId: number): Epoch | null {
    const row = this.#sql(`SELECT e.* FROM ${CURRENT_EPOCHS} WHERE b.id = ?`).get(mailboxId);
    return row ? toEpoch(row) : null;
  }

  oldestVisible(mailboxId: number): number | null { return oldestVisible(this.#db, mailboxId); }

  openEpoch(owner: Owner, mailboxId: number, epoch: { remoteMailboxId: string; cursor: string; since: number; liveAfter: number }, now: number): Promise<Epoch> {
    return this.#writer.run(owner, () => {
      if (!this.#sql('SELECT 1 FROM mailboxes WHERE id = ?').get(mailboxId)) throw mailboxGone();
      // The success of another folder says nothing about this one.
      const replaced = this.#sql('DELETE FROM mailbox_epochs WHERE mailbox_id = ?').run(mailboxId).changes > 0;
      if (replaced) this.#sql('UPDATE mailboxes SET last_success_at = NULL WHERE id = ?').run(mailboxId);
      const id = Number(this.#sql(`INSERT INTO mailbox_epochs
          (mailbox_id, uid_validity, last_uid, backfill_through, since, live_after, is_first, state, created_at, cursor, remote_mailbox_id, round, listing)
        VALUES (?, ?, 0, 0, ?, ?, 1, 'active', ?, ?, ?, 1, 'reading')`).run(mailboxId, randomUUID(), epoch.since, epoch.liveAfter, now, epoch.cursor, epoch.remoteMailboxId).lastInsertRowid);
      this.#sql('UPDATE mailboxes SET current_epoch_id = ? WHERE id = ?').run(id, mailboxId);
      return this.#epoch(id);
    });
  }

  relist(owner: Owner, epochId: number, next: { cursor: string; since: number; liveAfter: number }): Promise<Epoch> {
    return this.#writer.run(owner, () => {
      this.#epoch(epochId);
      this.#sql("UPDATE mailbox_epochs SET cursor = ?, since = ?, live_after = ?, round = round + 1, listing = 'reading' WHERE id = ?").run(next.cursor, next.since, next.liveAfter, epochId);
      // It may have left the mailbox while nobody was told, so its state is read again before it is loaded.
      this.#sql("UPDATE remote_items SET state = 'check' WHERE epoch_id = ? AND state = 'pending'").run(epochId);
      return this.#epoch(epochId);
    });
  }

  commitPage(owner: Owner, epochId: number, { items, next, done }: { items: FeedItem[]; next: string; done: boolean }): Promise<Epoch> {
    return this.#writer.run(owner, () => {
      const epoch = this.#epoch(epochId);
      if (epoch.listing !== 'reading') {
        for (const { id } of items) this.#markForCheck(epoch, id);
        this.#sql('UPDATE mailbox_epochs SET cursor = ? WHERE id = ?').run(next, epochId);
        return this.#epoch(epochId);
      }
      let position = Number(this.#sql('SELECT coalesce(max(position), 0) AS p FROM remote_items WHERE epoch_id = ? AND round = ?').get(epochId, epoch.round)!['p']);
      for (const item of items) {
        if (this.#listItem(epoch, item, position + 1)) position += 1;
        if (item.state) this.#noteInbox(owner.id, item.id, item.state);
      }
      if (done) {
        // What this listing did not name may be gone. Only its state tells.
        this.#sql("UPDATE remote_items SET state = 'check' WHERE epoch_id = ? AND round <> ? AND state IN ('stored','pending')").run(epochId, epoch.round);
      }
      this.#sql('UPDATE mailbox_epochs SET cursor = ?, listing = ? WHERE id = ?').run(next, !done ? 'reading' : epoch.first ? 'choosing' : 'done', epochId);
      return this.#epoch(epochId);
    });
  }

  #markForCheck(epoch: Epoch, remoteId: string): void {
    this.#sql(`INSERT INTO remote_items (epoch_id, remote_id, uid, state) VALUES (?1, ?2, ${NEXT_UID}, 'check')
      ON CONFLICT (epoch_id, remote_id) DO UPDATE SET state = 'check' WHERE state <> 'skipped'`).run(epoch.id, remoteId);
  }

  /** Returns whether the listing named the item for the first time. Only then a complete item is used as it is. */
  #listItem(epoch: Epoch, { id, state }: FeedItem, position: number): boolean {
    const row = this.#sql('SELECT * FROM remote_items WHERE epoch_id = ? AND remote_id = ?').get(epoch.id, id);
    const again = row?.['round'] === epoch.round;
    if (row?.['state'] === 'skipped' || !state || again) {
      this.#markForCheck(epoch, id);
    } else if (!state.mailboxIds.includes(epoch.remoteMailboxId)) {
      if (!row) return false;
      this.#markForCheck(epoch, id);
    } else if (row && this.#isLocated(epoch.id, Number(row['uid']))) {
      this.#writeState(epoch.id, id, 'stored', state);
      this.#writeFlags(epoch.id, Number(row['uid']), state);
    } else {
      const wanted = isWanted(row, { known: this.#messageId(epoch, id) !== null, receivedAt: state.receivedAt.getTime(), since: epoch.since });
      // Not remembered at all: a folder may hold many years of mail.
      if (!wanted && !row) return false;
      this.#writeState(epoch.id, id, wanted ? 'pending' : 'skipped', state);
    }
    if (!again) this.#sql('UPDATE remote_items SET round = ?, position = ? WHERE epoch_id = ? AND remote_id = ?').run(epoch.round, position, epoch.id, id);
    return !again;
  }

  toCheck(accountId: string): (Item & { waits: boolean })[] {
    return this.#sql(`SELECT i.remote_id, i.state, max(i.received_at) AS received_at, max(i.failures) AS failures, NULL AS position,
        min(e.is_first = 1 AND e.listing <> 'done' AND i.round = e.round AND i.received_at IS NULL) AS waits
      FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id WHERE b.account_id = ? AND i.state = 'check'
      GROUP BY i.remote_id ORDER BY min(e.id), min(i.uid)`).all(accountId).map((row) => ({ ...toItem(row), waits: row['waits'] === 1 }));
  }

  listed(epoch: { id: number; round: number }): Item[] {
    return this.#sql('SELECT * FROM remote_items WHERE epoch_id = ? AND round = ? ORDER BY position').all(epoch.id, epoch.round).map(toItem);
  }

  row(epochId: number, remoteId: string): Item | null {
    const row = this.#sql('SELECT * FROM remote_items WHERE epoch_id = ? AND remote_id = ?').get(epochId, remoteId);
    return row ? toItem(row) : null;
  }

  settle(owner: Owner, remoteId: string, state: FeedState | null): Promise<void> {
    return this.#writer.run(owner, () => {
      const epochs = this.#epochs(owner.id);
      const names = (epoch: Epoch) => state !== null && state.mailboxIds.includes(epoch.remoteMailboxId);
      const rows = new Map(epochs.map((epoch) => [epoch.id, this.#sql('SELECT uid, state, received_at FROM remote_items WHERE epoch_id = ? AND remote_id = ?').get(epoch.id, remoteId)]));
      const located = (epoch: Epoch) => { const row = rows.get(epoch.id); return row !== undefined && this.#isLocated(epoch.id, Number(row['uid'])); };
      const known = epochs[0] ? this.#messageId(epochs[0], remoteId) !== null : false;
      // It was loaded from another mailbox and is now only in the one where it had been skipped: it must not disappear.
      const loses = known && !epochs.some((epoch) => names(epoch) && rows.get(epoch.id)?.['state'] !== 'skipped');
      for (const epoch of epochs) {
        const row = rows.get(epoch.id);
        if (!state || !names(epoch)) {
          // A skipped one is not loaded either when it comes back, and any other is then judged anew by the window.
          if (row && row['state'] !== 'skipped') this.#sql("UPDATE remote_items SET state = 'absent', received_at = NULL WHERE epoch_id = ? AND remote_id = ?").run(epoch.id, remoteId);
        } else if (located(epoch)) {
          this.#writeState(epoch.id, remoteId, 'stored', state);
          this.#writeFlags(epoch.id, Number(row!['uid']), state);
        } else if (row?.['state'] !== 'skipped' || loses) {
          const wanted = isWanted(row, { known, receivedAt: state.receivedAt.getTime(), since: epoch.since });
          if (wanted || row) this.#writeState(epoch.id, remoteId, wanted ? 'pending' : 'skipped', state);
        }
      }
      this.#noteInbox(owner.id, remoteId, state);
    });
  }

  finishByPosition(owner: Owner, epochId: number, cut: number | null): Promise<void> {
    return this.#writer.run(owner, () => {
      const { round, liveAfter } = this.#epoch(epochId);
      if (cut !== null) this.#sql(`UPDATE remote_items SET state = 'skipped' WHERE epoch_id = ? AND round = ? AND position > ? AND state IN ('check','pending')
        AND (received_at IS NULL OR received_at < ?)`).run(epochId, round, cut, liveAfter);
      this.#finish(epochId);
    });
  }

  finishByTime(owner: Owner, epochId: number, limit: number): Promise<void> {
    return this.#writer.run(owner, () => {
      const { round, liveAfter } = this.#epoch(epochId);
      const old = "epoch_id = ?1 AND round = ?2 AND received_at < ?3 AND state IN ('check','pending','stored')";
      this.#sql(`UPDATE remote_items SET state = 'skipped' WHERE ${old} AND state <> 'stored' AND remote_id NOT IN (
        SELECT remote_id FROM remote_items WHERE ${old} ORDER BY received_at DESC, position LIMIT ?4)`).run(epochId, round, liveAfter, limit);
      this.#finish(epochId);
    });
  }

  #finish(epochId: number): void { this.#sql("UPDATE mailbox_epochs SET listing = 'done', is_first = 0 WHERE id = ?").run(epochId); }

  toLoad(accountId: string): { remoteId: string; receivedAt: number; size: number | null; failures: number; known: boolean }[] {
    return this.#sql(`SELECT i.remote_id, max(i.received_at) AS received_at, max(i.size) AS size, max(i.failures) AS failures,
        EXISTS (SELECT 1 FROM messages m WHERE m.account_id = ?1 AND m.content_key = ?2 || i.remote_id) AS known
      FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id WHERE b.account_id = ?1 AND i.state = 'pending' AND NOT ${WAITS_FOR_CHOICE}
      GROUP BY i.remote_id ORDER BY received_at, min(i.uid)`).all(accountId, `${this.#prefix}:`)
      .map((r) => ({ remoteId: String(r['remote_id']), receivedAt: Number(r['received_at']), size: r['size'] as number | null, failures: Number(r['failures']), known: r['known'] === 1 }));
  }

  commitMessages(owner: Owner, messages: { remoteId: string; size: number | null; message: Content | null }[]): Promise<number> {
    return this.#writer.run(owner, () => {
      let added = 0;
      for (const { remoteId, size, message } of messages) if (this.#link(owner.id, remoteId, size, message)) added += 1;
      return added;
    });
  }

  /** Makes a pending message visible in every mailbox that waits for it. Returns whether it is new to the account. */
  #link(accountId: string, remoteId: string, size: number | null, content: Content | null): boolean {
    const rows = this.#sql(`SELECT i.*, e.live_after FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id
      WHERE b.account_id = ? AND i.remote_id = ? AND i.state = 'pending' AND NOT ${WAITS_FOR_CHOICE}`).all(accountId, remoteId);
    // The mailbox was removed from the account meanwhile.
    const [first] = rows;
    if (!first) return false;
    const receivedAt = Number(first['received_at']);
    let id = this.#messageIdOf(accountId, remoteId);
    const isNew = id === null;
    if (id === null) {
      if (!content) return false;
      id = insertMessage(this.#db, accountId, {
        contentKey: `${this.#prefix}:${remoteId}`, receivedAt, size: Number(first['size'] ?? size ?? 0), origin: rows.some((r) => receivedAt >= Number(r['live_after'])) ? 'live' : 'backfill',
        providerThread: { id: first['thread_key'] as string | null }, ...content,
      }).id;
    }
    for (const row of rows) {
      this.#sql(`INSERT INTO message_locations (epoch_id, uid, message_id, seen, flagged) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (epoch_id, uid) DO UPDATE SET seen = excluded.seen, flagged = excluded.flagged, removed_at = NULL`).run(row['epoch_id']!, row['uid']!, id, row['seen'] ?? 0, row['flagged'] ?? 0);
      this.#sql("UPDATE remote_items SET state = 'stored', failures = CASE WHEN ? THEN failures ELSE 0 END WHERE epoch_id = ? AND remote_id = ?")
        .run(content?.parsed.status === 'failed' ? 1 : 0, row['epoch_id']!, remoteId);
    }
    return isNew;
  }

  countFailure(owner: Owner, remoteId: string, { limit, placeholder, now }: { limit: number; placeholder: Content; now: number }): Promise<void> {
    return this.#writer.run(owner, () => {
      const waiting = `epoch_id IN (SELECT e.id FROM ${CURRENT_EPOCHS} WHERE b.account_id = ?1) AND remote_id = ?2 AND state IN ('check','pending')`;
      this.#sql(`UPDATE remote_items SET failures = failures + 1 WHERE ${waiting}`).run(owner.id, remoteId);
      const rows = this.#sql(`SELECT * FROM remote_items WHERE ${waiting} AND failures >= ?3`).all(owner.id, remoteId, limit);
      if (rows.length === 0) return;
      const known = this.#messageIdOf(owner.id, remoteId) !== null;
      for (const row of rows) {
        const epochId = Number(row['epoch_id']);
        if (known && row['state'] === 'check') {
          // It stays as it is, until the provider names it again.
          this.#sql('UPDATE remote_items SET state = ? WHERE epoch_id = ? AND remote_id = ?').run(this.#isLocated(epochId, Number(row['uid'])) ? 'stored' : 'absent', epochId, remoteId);
        } else if (row['state'] === 'check') {
          this.#sql("UPDATE remote_items SET state = 'pending', received_at = coalesce(received_at, ?), size = coalesce(size, 0) WHERE epoch_id = ? AND remote_id = ?")
            .run(this.#guessReceived(epochId, row, now), epochId, remoteId);
        }
      }
      this.#link(owner.id, remoteId, 0, placeholder);
    });
  }

  /** For a message whose state cannot be read. A listed one is as old as the next one after it, and never counts as new mail without a proof. */
  #guessReceived(epochId: number, row: Row, now: number): number {
    const epoch = this.#epoch(epochId);
    if (row['position'] === null) return now;
    const next = this.#sql('SELECT received_at FROM remote_items WHERE epoch_id = ? AND round = ? AND position > ? AND received_at IS NOT NULL ORDER BY position LIMIT 1')
      .get(epochId, row['round']!, row['position']!);
    return Number(next?.['received_at'] ?? epoch.liveAfter - 1);
  }

  example(accountId: string, except: readonly string[], failureLimit: number): { remoteId: string; size: number | null } | null {
    const row = this.#sql(`SELECT i.remote_id, i.size FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id
      WHERE b.account_id = ? AND i.state = 'stored' AND i.remote_id NOT IN (SELECT value FROM json_each(?)) AND i.failures < ? ORDER BY i.size, i.uid DESC LIMIT 1`).get(accountId, JSON.stringify(except), failureLimit);
    return row ? { remoteId: String(row['remote_id']), size: row['size'] as number | null } : null;
  }

  hasRemovals(accountId: string): boolean {
    return this.#sql(`SELECT 1 FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id JOIN message_locations l ON l.epoch_id = e.id AND l.uid = i.uid
      WHERE b.account_id = ? AND i.state = 'absent' AND l.removed_at IS NULL LIMIT 1`).get(accountId) !== undefined;
  }

  /** A message that is on its way to another mailbox stays visible until it is there. `missing` mailboxes hold back nothing. */
  publishRemovals(owner: Owner, missing: readonly number[], now: number): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#sql(`UPDATE message_locations SET removed_at = ?1 WHERE removed_at IS NULL AND (epoch_id, uid) IN (
        SELECT i.epoch_id, i.uid FROM ${CURRENT_EPOCHS} JOIN remote_items i ON i.epoch_id = e.id WHERE b.account_id = ?2 AND i.state = 'absent'
          AND NOT EXISTS (SELECT 1 FROM mailboxes b2 JOIN remote_items i2 ON i2.epoch_id = b2.current_epoch_id
            WHERE b2.account_id = ?2 AND i2.remote_id = i.remote_id AND i2.state IN ('check','pending') AND b2.id NOT IN (SELECT value FROM json_each(?3))))`)
        .run(now, owner.id, JSON.stringify(missing));
    });
  }

  /** The changes were read to the end and no listing is open. */
  mailboxSucceeded(owner: Owner, mailboxId: number, now: number): Promise<void> {
    return this.#writer.run(owner, () => {
      this.#sql('UPDATE mailboxes SET error_code = NULL, last_success_at = ? WHERE id = ?').run(now, mailboxId);
    });
  }

  mailboxFailed(owner: Owner, mailboxId: number, code: string): Promise<void> {
    return this.#writer.run(owner, () => { this.#sql('UPDATE mailboxes SET error_code = ? WHERE id = ?').run(code, mailboxId); });
  }

  #epochs(accountId: string): Epoch[] { return this.#sql(`SELECT e.* FROM ${CURRENT_EPOCHS} WHERE b.account_id = ? ORDER BY e.id`).all(accountId).map(toEpoch); }
  /** Throws when the mailbox was removed from the account meanwhile. */
  #epoch(id: number): Epoch {
    const row = this.#sql('SELECT * FROM mailbox_epochs WHERE id = ?').get(id);
    if (!row) throw mailboxGone();
    return toEpoch(row);
  }
  #messageId(epoch: Epoch, remoteId: string): number | null {
    return this.#messageIdOf(String(this.#sql('SELECT account_id FROM mailboxes WHERE id = ?').get(epoch.mailboxId)!['account_id']), remoteId);
  }
  #messageIdOf(accountId: string, remoteId: string): number | null {
    return (this.#sql('SELECT id FROM messages WHERE account_id = ? AND content_key = ?').get(accountId, `${this.#prefix}:${remoteId}`)?.['id'] ?? null) as number | null;
  }
  #isLocated(epochId: number, uid: number): boolean {
    return this.#sql('SELECT 1 FROM message_locations WHERE epoch_id = ? AND uid = ? AND removed_at IS NULL').get(epochId, uid) !== undefined;
  }
  /** In every row of the message, also where it is absent or skipped, so that they never disagree. */
  #noteInbox(accountId: string, remoteId: string, state: FeedState | null): void {
    const known = state?.inInbox ?? null;
    this.#sql(`UPDATE remote_items SET in_inbox = ? WHERE remote_id = ? AND epoch_id IN (SELECT e.id FROM ${CURRENT_EPOCHS} WHERE b.account_id = ?)`)
      .run(known === null ? null : known ? 1 : 0, remoteId, accountId);
  }
  #writeFlags(epochId: number, uid: number, state: FeedState): void {
    this.#sql('UPDATE message_locations SET seen = ?, flagged = ? WHERE epoch_id = ? AND uid = ?').run(state.seen ? 1 : 0, state.flagged ? 1 : 0, epochId, uid);
  }
  #writeState(epochId: number, remoteId: string, to: ItemState, state: FeedState): void {
    this.#sql(`INSERT INTO remote_items (epoch_id, remote_id, uid, state, received_at, size, thread_key, seen, flagged) VALUES (?1, ?2, ${NEXT_UID}, ?3, ?4, ?5, ?6, ?7, ?8)
      ON CONFLICT (epoch_id, remote_id) DO UPDATE SET state = excluded.state, received_at = excluded.received_at, size = excluded.size, thread_key = excluded.thread_key,
        seen = excluded.seen, flagged = excluded.flagged, failures = CASE excluded.state WHEN 'stored' THEN 0 ELSE failures END`)
      .run(epochId, remoteId, to, state.receivedAt.getTime(), state.size, state.threadId, state.seen ? 1 : 0, state.flagged ? 1 : 0);
  }
}

/** For the epoch ?1. */
const NEXT_UID = '(SELECT coalesce(max(uid), 0) + 1 FROM remote_items WHERE epoch_id = ?1)';

/** The next cycle no longer lists this mailbox. */
function mailboxGone(): MailtrixError { return new MailtrixError('not_found', 'the mailbox is no longer part of the account'); }

function toEpoch(row: Row): Epoch {
  return {
    id: Number(row['id']), mailboxId: Number(row['mailbox_id']), remoteMailboxId: String(row['remote_mailbox_id']), cursor: String(row['cursor']),
    since: Number(row['since']), liveAfter: Number(row['live_after']), first: row['is_first'] === 1, round: Number(row['round']), listing: row['listing'] as Epoch['listing'],
  };
}

function toItem(row: Row): Item {
  return { remoteId: String(row['remote_id']), state: row['state'] as ItemState, receivedAt: row['received_at'] as number | null, failures: Number(row['failures']), position: row['position'] as number | null };
}

/**
 * Whether a message that is in the mailbox, but not visible there, is loaded. The window decides only once: a row in
 * `check` or `pending` with a receive time was accepted, and a later window does not take that back. Leaving the mailbox
 * clears the receive time, so a message that returns is judged anew. Callers decide about `skipped` rows themselves.
 */
export function isWanted(row: Row | undefined, message: { known: boolean; receivedAt: number; since: number }): boolean {
  const accepted = (row?.['state'] === 'check' || row?.['state'] === 'pending') && row['received_at'] !== null;
  return accepted || message.known || message.receivedAt >= message.since;
}
