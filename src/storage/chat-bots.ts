import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ChatAllowedKind, ChatBotKind, ChatBotState, ChatContent, ChatHost } from '../domain/contracts/chat-names.ts';

/** A bot as it is set up. The database raises `revision` with every change of access, accounts or content. */
export interface BotRow {
  id: string; kind: ChatBotKind; host: ChatHost | null; credentialRef: string; name: string; externalId: string; content: ChatContent;
  /** The first one is the one that a new conversation starts with. */
  accountIds: string[]; userIds: string[]; chatIds: string[];
  enabled: boolean; enabledAt: number | null; discover: boolean; revision: number;
  state: ChatBotState; lastOkAt: number | null; lastError: string | null; createdAt: number;
}

export type NewBotRow = Pick<BotRow, 'id' | 'kind' | 'host' | 'credentialRef' | 'name' | 'externalId' | 'content'> & { identitySha256: string };

export const listBots = (db: DatabaseSync): BotRow[] => db.prepare('SELECT * FROM chat_bots ORDER BY id').all().map((row) => toBot(db, row));
export function getBot(db: DatabaseSync, id: string): BotRow | null {
  const row = db.prepare('SELECT * FROM chat_bots WHERE id = ?').get(id);
  return row ? toBot(db, row) : null;
}
export const hasIdentity = (db: DatabaseSync, identitySha256: string): boolean => db.prepare('SELECT 1 FROM chat_bots WHERE identity_sha256 = ?').get(identitySha256) !== undefined;

export function insertBot(db: DatabaseSync, bot: NewBotRow, now: number): void {
  db.prepare('INSERT INTO chat_bots (id, kind, host, credential_ref, identity_sha256, bot_name, bot_external_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(bot.id, bot.kind, bot.host, bot.credentialRef, bot.identitySha256, bot.name, bot.externalId, bot.content, now);
}
/** With its lists, conversations and confirmations. */
export function deleteBot(db: DatabaseSync, id: string): void { db.prepare('DELETE FROM chat_bots WHERE id = ?').run(id); }

export function setBotContent(db: DatabaseSync, id: string, content: ChatContent): void { db.prepare('UPDATE chat_bots SET content = ? WHERE id = ?').run(content, id); }
/** Takes the place of the accounts that were set before. */
export function setBotAccounts(db: DatabaseSync, id: string, accountIds: readonly string[]): void {
  db.prepare('DELETE FROM chat_bot_accounts WHERE bot_id = ?').run(id);
  for (const [position, accountId] of accountIds.entries()) db.prepare('INSERT INTO chat_bot_accounts (bot_id, account_id, position) VALUES (?, ?, ?)').run(id, accountId, position);
}
export function addAllowed(db: DatabaseSync, id: string, kind: ChatAllowedKind, externalId: string): void {
  db.prepare('INSERT INTO chat_allowed (bot_id, kind, external_id) VALUES (?, ?, ?)').run(id, kind, externalId);
}
export function removeAllowed(db: DatabaseSync, id: string, kind: ChatAllowedKind, externalId: string): void {
  db.prepare('DELETE FROM chat_allowed WHERE bot_id = ? AND kind = ? AND external_id = ?').run(id, kind, externalId);
}

/** `enabled_at` divides the messages that count from the ones before, so it stays while the bot only leaves the search for ids. */
export function enableBot(db: DatabaseSync, id: string, discover: boolean, now: number): void {
  db.prepare("UPDATE chat_bots SET enabled_at = CASE WHEN enabled = 1 AND discover = ?1 THEN enabled_at ELSE ?2 END, state = CASE WHEN enabled = 1 THEN state ELSE 'off' END, enabled = 1, discover = ?1 WHERE id = ?3")
    .run(discover ? 1 : 0, now, id);
}
export function disableBot(db: DatabaseSync, id: string): void { db.prepare("UPDATE chat_bots SET enabled = 0, discover = 0, state = 'off', last_error = NULL WHERE id = ?").run(id); }

/** What the daemon knows of the connection. Raises no revision. */
export function setBotState(db: DatabaseSync, id: string, state: ChatBotState, error: string | null, okAt: number | null): void {
  db.prepare('UPDATE chat_bots SET state = ?, last_error = ?, last_ok_at = coalesce(?, last_ok_at) WHERE id = ? AND enabled = 1').run(state, error, okAt, id);
}

/** The listed chats that are known to be groups: a group of Telegram has a negative id, one of Feishu is known once somebody wrote in it. */
export function groupsOf(db: DatabaseSync, { id, kind, chatIds }: BotRow): string[] {
  if (kind === 'telegram') return chatIds.filter((chat) => chat.startsWith('-'));
  const seen = db.prepare(`SELECT chat_id FROM chat_conversations WHERE bot_id = ?1 AND chat_type = 'group' UNION SELECT chat_id FROM chat_refused_senders WHERE bot_id = ?1 AND chat_type = 'group'`).all(id);
  const groups = new Set(seen.map((row) => String(row['chat_id'])));
  return chatIds.filter((chat) => groups.has(chat));
}

function toBot(db: DatabaseSync, row: Record<string, SQLOutputValue>): BotRow {
  const id = String(row['id']);
  const allowed = (kind: ChatAllowedKind) => db.prepare('SELECT external_id FROM chat_allowed WHERE bot_id = ? AND kind = ? ORDER BY external_id').all(id, kind).map((one) => String(one['external_id']));
  return {
    id, kind: row['kind'] as ChatBotKind, host: row['host'] as ChatHost | null, credentialRef: String(row['credential_ref']), name: String(row['bot_name']), externalId: String(row['bot_external_id']),
    content: row['content'] as ChatContent, accountIds: db.prepare('SELECT account_id FROM chat_bot_accounts WHERE bot_id = ? ORDER BY position').all(id).map((one) => String(one['account_id'])),
    userIds: allowed('user'), chatIds: allowed('chat'), enabled: row['enabled'] === 1, enabledAt: row['enabled_at'] as number | null, discover: row['discover'] === 1, revision: Number(row['revision']),
    state: row['state'] as ChatBotState, lastOkAt: row['last_ok_at'] as number | null, lastError: row['last_error'] as string | null, createdAt: Number(row['created_at']),
  };
}
