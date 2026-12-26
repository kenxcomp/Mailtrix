import type { DatabaseSync } from 'node:sqlite';

export type CredentialKind = 'imap' | 'llm' | 'oauth' | 'channel';
export type RefState = 'creating' | 'active' | 'deleting';

export function insertRef(db: DatabaseSync, ref: string, kind: CredentialKind, now: number): void {
  db.prepare("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES (?, ?, 'creating', ?)").run(ref, kind, now);
}

export function setRefState(db: DatabaseSync, ref: string, state: RefState, now: number): void {
  db.prepare('UPDATE credential_refs SET state = ?, updated_at = ? WHERE ref = ?').run(state, now, ref);
}

/** Refs whose Keychain item must go: an unfinished change or a removed owner. */
export function leftoverRefs(db: DatabaseSync): { ref: string; kind: CredentialKind; state: RefState }[] {
  return db.prepare("SELECT ref, kind, state FROM credential_refs WHERE state <> 'active' ORDER BY updated_at").all()
    .map((r) => ({ ref: String(r['ref']), kind: r['kind'] as CredentialKind, state: r['state'] as RefState }));
}

export function deleteRef(db: DatabaseSync, ref: string): void {
  db.prepare("DELETE FROM credential_refs WHERE ref = ? AND state <> 'active'").run(ref);
}

/** The account a deleted credential belonged to, from the audit row written when it was stored. */
export function ownerOfRef(db: DatabaseSync, ref: string): string | null {
  const row = db.prepare("SELECT account_id FROM audit_log WHERE event = 'credential.stored' AND json_extract(detail_json, '$.ref') = ?").get(ref);
  return (row?.['account_id'] ?? null) as string | null;
}
