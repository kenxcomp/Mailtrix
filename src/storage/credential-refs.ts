import type { DatabaseSync } from 'node:sqlite';

export type CredentialKind = 'imap' | 'llm' | 'oauth' | 'channel';
export type RefState = 'creating' | 'active' | 'deleting';

/** `parts` is 0 for one item named by the ref, otherwise the size of a bundle. It is stored before the first item is written. */
export function insertRef(db: DatabaseSync, ref: string, kind: CredentialKind, parts: number, now: number): void {
  db.prepare("INSERT INTO credential_refs (ref, kind, state, updated_at, parts) VALUES (?, ?, 'creating', ?, ?)").run(ref, kind, now, parts);
}

/** The size of the bundle behind a ref. 0 for a single item and for a ref that is gone. */
export function partsOf(db: DatabaseSync, ref: string): number {
  return Number(db.prepare('SELECT parts FROM credential_refs WHERE ref = ?').get(ref)?.['parts'] ?? 0);
}

export function setRefState(db: DatabaseSync, ref: string, state: RefState, now: number): void {
  db.prepare('UPDATE credential_refs SET state = ?, updated_at = ? WHERE ref = ?').run(state, now, ref);
}

/** Refs whose Keychain items must go: an unfinished change or a removed owner. */
export function leftoverRefs(db: DatabaseSync): { ref: string; kind: CredentialKind; state: RefState; parts: number }[] {
  return db.prepare("SELECT ref, kind, state, parts FROM credential_refs WHERE state <> 'active' ORDER BY updated_at").all()
    .map((r) => ({ ref: String(r['ref']), kind: r['kind'] as CredentialKind, state: r['state'] as RefState, parts: Number(r['parts']) }));
}

export function deleteRef(db: DatabaseSync, ref: string): void {
  db.prepare("DELETE FROM credential_refs WHERE ref = ? AND state <> 'active'").run(ref);
}

/** The account a deleted credential belonged to, from the audit row written when it was stored or refreshed. */
export function ownerOfRef(db: DatabaseSync, ref: string): string | null {
  const row = db.prepare("SELECT account_id FROM audit_log WHERE event IN ('credential.stored', 'credential.refreshed') AND json_extract(detail_json, '$.ref') = ?").get(ref);
  return (row?.['account_id'] ?? null) as string | null;
}
