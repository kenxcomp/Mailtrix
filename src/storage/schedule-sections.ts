import type { DatabaseSync } from 'node:sqlite';
import type { FallbackReason } from '../domain/contracts/enums.ts';
import type { SectionEngine } from '../domain/contracts/hub-names.ts';
import type { SectionItems } from '../schedule/items.ts';

export interface StoredSection {
  accountId: string; engine: SectionEngine; fallbackReason: FallbackReason | null; noteworthy: boolean;
  /** The answer of the model or a list. What the program itself says comes from `items` and is added wherever the section is shown. */
  text: string; items: SectionItems;
  /** The highest message id when it was made. */
  upto: number;
}

/** By account. */
export function readSections(db: DatabaseSync, runId: number): StoredSection[] {
  return db.prepare('SELECT * FROM schedule_sections WHERE run_id = ? ORDER BY account_id').all(runId).map((row) => ({
    accountId: String(row['account_id']), engine: row['engine'] as SectionEngine, fallbackReason: row['fallback_reason'] as FallbackReason | null, noteworthy: row['noteworthy'] === 1,
    text: String(row['text']), items: JSON.parse(String(row['items_json'])) as SectionItems, upto: Number(row['upto_message_id']),
  }));
}

export function insertSection(db: DatabaseSync, runId: number, section: StoredSection): void {
  const { accountId, engine, fallbackReason, noteworthy, text, items, upto } = section;
  db.prepare('INSERT INTO schedule_sections (run_id, account_id, engine, fallback_reason, noteworthy, text, items_json, upto_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(runId, accountId, engine, fallbackReason, noteworthy ? 1 : 0, text, JSON.stringify(items), upto);
}
