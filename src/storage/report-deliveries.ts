import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryReason, DeliveryState } from '../domain/contracts/hub-names.ts';

/** One row for each channel. Call in the transaction that ends the run. */
export function insertDeliveries(db: DatabaseSync, runId: number, channelIds: readonly string[], now: number): void {
  const insert = db.prepare("INSERT INTO schedule_deliveries (run_id, channel, state, created_at) VALUES (?, ?, 'pending', ?)");
  for (const channel of channelIds) insert.run(runId, channel, now);
}

/** By channel. */
export function readDeliveries(db: DatabaseSync, runId: number): { channel: string; state: DeliveryState; reason: DeliveryReason | null; sentAt: number | null }[] {
  return db.prepare('SELECT channel, state, reason, sent_at FROM schedule_deliveries WHERE run_id = ? ORDER BY channel').all(runId).map((row) => ({
    channel: String(row['channel']), state: row['state'] as DeliveryState, reason: row['reason'] as DeliveryReason | null, sentAt: row['sent_at'] as number | null,
  }));
}
