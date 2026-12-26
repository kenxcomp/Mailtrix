import type { DatabaseSync } from 'node:sqlite';
import type { DigestSection } from '../domain/types.ts';
import { IS_VISIBLE } from './visibility.ts';

export function listSections(db: DatabaseSync): DigestSection[] {
  return db.prepare('SELECT id, title, position FROM digest_sections ORDER BY position, id').all()
    .map((r) => ({ id: String(r['id']), title: String(r['title']), position: Number(r['position']) }));
}

/** Rules, enabled or not, that name the section. */
export function rulesUsing(db: DatabaseSync, sectionId: string): number {
  return Number(db.prepare("SELECT count(*) AS n FROM rules WHERE json_extract(action_json, '$.digest_section') = ?").get(sectionId)!['n']);
}

/** What decides the section of a subscription: its manual assignment, else what the rules say about its newest visible message. */
export function sectionBasis(db: DatabaseSync, subscriptionId: number): { assigned: string | null; newestMessageId: number | null } {
  const assigned = (db.prepare('SELECT section_id FROM subscriptions WHERE id = ?').get(subscriptionId)?.['section_id'] ?? null) as string | null;
  const newest = db.prepare(`SELECT m.id FROM digest_entries d JOIN messages m ON m.id = d.message_id
    WHERE d.subscription_id = ? AND ${IS_VISIBLE} ORDER BY m.received_at DESC, m.id DESC LIMIT 1`).get(subscriptionId);
  return { assigned, newestMessageId: newest ? Number(newest['id']) : null };
}
