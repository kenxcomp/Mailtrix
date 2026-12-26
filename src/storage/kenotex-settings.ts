import type { DatabaseSync } from 'node:sqlite';

export interface KenotexSettings {
  enabled: boolean; identity: string | null; category: { id: string; name: string } | null;
  /** Random, new with every `enable` and `disable`: a request belongs to the settings under which it was made. */
  revision: string;
  accounts: string[];
}

export function readKenotexSettings(db: DatabaseSync): KenotexSettings {
  const row = db.prepare('SELECT * FROM kenotex_settings WHERE id = 1').get()!;
  return {
    enabled: row['enabled'] === 1, identity: row['identity'] as string | null, revision: String(row['revision']),
    category: row['category_id'] === null ? null : { id: String(row['category_id']), name: String(row['category_name']) },
    accounts: db.prepare('SELECT account_id FROM kenotex_accounts ORDER BY account_id').all().map((r) => String(r['account_id'])),
  };
}

/** Enabled in general and for this account. */
export function kenotexCovers({ enabled, accounts }: KenotexSettings, accountId: string): boolean {
  return enabled && accounts.includes(accountId);
}

export function storeKenotexSettings(db: DatabaseSync, settings: Omit<KenotexSettings, 'enabled' | 'revision'> | null, revision: string): void {
  db.prepare('UPDATE kenotex_settings SET enabled = ?, identity = ?, category_id = ?, category_name = ?, revision = ? WHERE id = 1')
    .run(settings ? 1 : 0, settings?.identity ?? null, settings?.category?.id ?? null, settings?.category?.name ?? null, revision);
  db.prepare('DELETE FROM kenotex_accounts').run();
  for (const id of settings?.accounts ?? []) db.prepare('INSERT INTO kenotex_accounts (account_id) VALUES (?)').run(id);
}
