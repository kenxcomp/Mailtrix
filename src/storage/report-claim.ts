import type { DatabaseSync } from 'node:sqlite';
import type { NotificationFailureReason } from '../domain/contracts/enums.ts';
import { latestDeadline } from '../domain/deadline.ts';
import type { ChannelConfig } from '../domain/types.ts';
import type { MailHead } from '../schedule/items.ts';
import { listAccounts } from './accounts.ts';
import { writeAudit } from './audit.ts';
import { getChannel } from './channel-store.ts';
import { DeliveryRows, DUE_AT } from './deliveries.ts';
import { listNames, mailHeads } from './schedule-items.ts';
import { toRun } from './schedule-runs.ts';
import { readSections, type StoredSection } from './schedule-sections.ts';
import { getSchedule, type ScheduleDefinition } from './schedules.ts';
import type { Writer } from './writer.ts';

export interface ReportPart { label: string; section: StoredSection; /** By message id. */ heads: ReadonlyMap<number, MailHead>; listNames: ReadonlyMap<number, string> }
/** What a channel may be told of one run, as it is stored now. */
export interface ClaimedReport {
  id: number; runId: number; scheduleId: string; definition: ScheduleDefinition; createdAt: Date; parts: ReportPart[]; channel: ChannelConfig;
  /** Of each account in `parts`, by id. */
  generations: ReadonlyMap<string, string>;
}

/** Deliveries of reports. They belong to a run and not to an account, so every step checks for itself what the channel may still get. */
export class ReportStorage {
  readonly #db: DatabaseSync;
  readonly #writer: Writer;
  readonly #now: () => Date;
  readonly #rows: DeliveryRows;
  constructor(db: DatabaseSync, writer: Writer, now: () => Date) { this.#db = db; this.#writer = writer; this.#now = now; this.#rows = new DeliveryRows(db, 'schedule_deliveries'); }

  /** Takes the next due row of one channel, with the sections of the accounts that are both in the schedule and in the channel now. */
  claim(channelId: string): Promise<({ kind: 'claimed' } & ClaimedReport) | { kind: 'suppressed' } | null> {
    return this.#writer.runShared(() => {
      const now = this.#now().getTime();
      const row = this.#db.prepare(`SELECT id, run_id, created_at FROM schedule_deliveries WHERE channel = :channel AND state = 'pending' AND ${DUE_AT} <= :now ORDER BY id LIMIT 1`)
        .get({ channel: channelId, now, latest: latestDeadline(now) });
      if (!row) return null;
      const [id, runId] = [Number(row['id']), Number(row['run_id'])];
      const run = toRun(this.#db.prepare('SELECT * FROM schedule_runs WHERE id = ?').get(runId)!);
      const channel = getChannel(this.#db, channelId);
      const included = getSchedule(this.#db, run.scheduleId)?.accountIds;
      const accounts = new Map(listAccounts(this.#db).filter((account) => (included?.includes(account.id) ?? true) && (channel?.accountIds?.includes(account.id) ?? true)).map((account) => [account.id, account]));
      const sections = readSections(this.#db, runId).filter(({ accountId }) => accounts.has(accountId));
      // One section that matters is enough. The channel then gets them all, as the user reads them in the history.
      const matters = sections.some(({ noteworthy }) => noteworthy || run.definition.options.always === true);
      if (!channel?.enabled || !matters) {
        this.#db.prepare("UPDATE schedule_deliveries SET state = 'suppressed', reason = 'obsolete' WHERE id = ?").run(id);
        return { kind: 'suppressed' };
      }
      this.#rows.take(id);
      return {
        kind: 'claimed', id, runId, scheduleId: run.scheduleId, definition: run.definition, createdAt: new Date(Number(row['created_at'])), channel,
        generations: new Map(sections.map(({ accountId }) => [accountId, accounts.get(accountId)!.generation])),
        parts: sections.map((section) => ({
          section, label: accounts.get(section.accountId)!.label, heads: mailHeads(this.#db, section.accountId, [...section.items.groups.flatMap(({ ids }) => ids), ...section.items.byRule.ids]),
          listNames: listNames(this.#db, section.accountId, section.items.groups.flatMap(({ listId }) => (listId === undefined ? [] : [listId]))),
        })),
      };
    });
  }

  /** The last check, directly before the delivery and for every kind of channel. False when anything changed that the text was made of: then nothing may be sent, and the row is claimed again. */
  authorize({ id, runId, channel: claimed, generations }: Pick<ClaimedReport, 'id' | 'runId' | 'channel' | 'generations'>): Promise<boolean> {
    return this.#writer.runShared(() => {
      if (!this.#rows.sending(id)) return false;
      const channel = getChannel(this.#db, claimed.id);
      const now = new Map(listAccounts(this.#db).map((account) => [account.id, account.generation]));
      const same = channel !== null && channel.enabled && channel.credentialRef === claimed.credentialRef && channel.content === claimed.content
        && JSON.stringify(channel.accountIds) === JSON.stringify(claimed.accountIds) && [...generations].every(([account, generation]) => now.get(account) === generation);
      if (!same) { this.#rows.putBack(id, null); return false; }
      // As for an alert, only what leaves this computer is a request.
      if (channel.kind !== 'native') writeAudit(this.#db, { at: this.#now().getTime(), actor: 'daemon', event: 'channel.request', detail: { channel: channel.id, kind: channel.kind, content: channel.content, run: runId } });
      return true;
    });
  }

  markSent(id: number): Promise<void> { return this.#writer.runShared(() => { this.#rows.sent(id, this.#now().getTime()); }); }
  markFailed(id: number): Promise<number | null> { return this.#writer.runShared(() => this.#rows.failedNative(id)); }
  retryLater(id: number, askedMs: number | null): Promise<void> { return this.#writer.runShared(() => { this.#rows.retryLater(id, askedMs, this.#now().getTime()); }); }
  postpone(id: number, waitMs: number): Promise<void> { return this.#writer.runShared(() => { this.#rows.putBack(id, this.#now().getTime() + waitMs); }); }
  reject(id: number, reason: NotificationFailureReason): Promise<void> { return this.#writer.runShared(() => { this.#rows.fail(id, reason); }); }

  /** When the next waiting row of the channel is due, or null. */
  nextDue(channelId: string): number | null {
    return (this.#db.prepare(`SELECT min(${DUE_AT}) AS at FROM schedule_deliveries WHERE channel = :channel AND state = 'pending'`)
      .get({ channel: channelId, latest: latestDeadline(this.#now().getTime()) })?.['at'] ?? null) as number | null;
  }
}

/** At the start of the engine, when nobody else delivers. */
export function recoverReports(db: DatabaseSync): void { new DeliveryRows(db, 'schedule_deliveries').recover(); }
