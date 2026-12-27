import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { CatchUpMode, ScheduleKind } from '../domain/contracts/hub-names.ts';
import type { ScheduleOptions } from '../domain/contracts/hub-schemas.ts';

/** What a report is made of. A run keeps a copy, so that its report is what the user asked for when it was due. */
export interface ScheduleDefinition {
  title: string; kind: ScheduleKind; prompt: string | null; cron: string;
  /** Null: the zone of the computer at that moment. */
  timezone: string | null;
  /** Null: every enabled account. */
  accountIds: string[] | null;
  channelIds: string[]; options: ScheduleOptions;
}
export interface StoredSchedule extends ScheduleDefinition {
  id: string;
  catchUp: CatchUpMode; enabled: boolean;
  /** The newest time that was dealt with. */
  cursorAt: number;
}

/** By id. */
export function listSchedules(db: DatabaseSync): StoredSchedule[] { return db.prepare('SELECT * FROM schedules ORDER BY id').all().map(toSchedule); }

export function getSchedule(db: DatabaseSync, id: string): StoredSchedule | null {
  const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  return row ? toSchedule(row) : null;
}

export function insertSchedule(db: DatabaseSync, schedule: StoredSchedule, now: number): void {
  const { id, title, kind, cron, timezone, prompt, accountIds, channelIds, options, catchUp, enabled, cursorAt } = schedule;
  db.prepare(`INSERT INTO schedules (id, title, kind, cron, timezone, prompt, account_ids, channel_ids, options_json, catch_up, enabled, cursor_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, title, kind, cron, timezone, prompt, accountIds && JSON.stringify(accountIds), JSON.stringify(channelIds), JSON.stringify(options), catchUp, enabled ? 1 : 0, cursorAt, now, now);
}

/** The cursor goes to now, so that enabling starts nothing from the past. */
export function setScheduleEnabled(db: DatabaseSync, id: string, enabled: boolean, now: number): void {
  db.prepare('UPDATE schedules SET enabled = ?, cursor_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, now, now, id);
}

export function moveCursor(db: DatabaseSync, id: string, cursorAt: number): void { db.prepare('UPDATE schedules SET cursor_at = ? WHERE id = ?').run(cursorAt, id); }

export function deleteSchedule(db: DatabaseSync, id: string): void { db.prepare('DELETE FROM schedules WHERE id = ?').run(id); }

/** Part of the removal of a channel or an account: a later one with the same id must not inherit a report. A list that becomes empty disables its schedule, because it never comes to mean all. */
function dropFromSchedules(db: DatabaseSync, list: 'channel_ids' | 'account_ids', id: string, now: number): void {
  db.prepare(`UPDATE schedules SET ${list} = (SELECT json_group_array(value) FROM json_each(${list}) WHERE value <> :id), revision = revision + 1, updated_at = :now,
      enabled = CASE WHEN EXISTS (SELECT 1 FROM json_each(${list}) WHERE value <> :id) THEN enabled ELSE 0 END
    WHERE EXISTS (SELECT 1 FROM json_each(${list}) WHERE value = :id)`).run({ id, now });
}
export const dropChannelFromSchedules = (db: DatabaseSync, channelId: string, now: number): void => dropFromSchedules(db, 'channel_ids', channelId, now);
export const dropAccountFromSchedules = (db: DatabaseSync, accountId: string, now: number): void => dropFromSchedules(db, 'account_ids', accountId, now);

function toSchedule(row: Record<string, SQLOutputValue>): StoredSchedule {
  const accounts = row['account_ids'] as string | null;
  return {
    id: String(row['id']), title: String(row['title']), kind: row['kind'] as ScheduleKind, cron: String(row['cron']), timezone: row['timezone'] as string | null, prompt: row['prompt'] as string | null,
    accountIds: accounts === null ? null : JSON.parse(accounts) as string[], channelIds: JSON.parse(String(row['channel_ids'])) as string[],
    options: JSON.parse(String(row['options_json'])) as ScheduleOptions, catchUp: row['catch_up'] as CatchUpMode, enabled: row['enabled'] === 1, cursorAt: Number(row['cursor_at']),
  };
}
