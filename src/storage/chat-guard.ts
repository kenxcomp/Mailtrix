import { constants, type DatabaseSync } from 'node:sqlite';

const { SQLITE_DENY, SQLITE_IGNORE, SQLITE_INSERT, SQLITE_OK, SQLITE_READ, SQLITE_SELECT } = constants;

/**
 * What a user says to a bot, and to whom a bot listens, is nothing for a coding agent (plan 4B, section 7). Says how SQLite
 * has to treat a read of a table `chat_*`, null for everything else.
 *
 * SQLite itself looks for children of a new row when a table has triggers: `chat_conversations.draft_id` for a draft. It does
 * so after the triggers and without a query, so it can be told from a statement that reads. It gets a null, which no id is equal to.
 */
export function chatReads(): (action: number, table: string | null, trigger: string | null) => number | null {
  let checksKeys = false;
  return (action, table, trigger) => {
    if (trigger !== null) checksKeys = true;
    else if (action === SQLITE_INSERT || action === SQLITE_SELECT) checksKeys = false;
    if (action !== SQLITE_READ || table === null || !/^chat_/i.test(table)) return null;
    return checksKeys && trigger === null ? SQLITE_IGNORE : SQLITE_DENY;
  };
}

/** For the read-only connection of the MCP server. */
export function denyChats(db: DatabaseSync): DatabaseSync {
  const ofChat = chatReads();
  db.setAuthorizer((action, table, _column, _database, trigger) => ofChat(action, table, trigger) ?? SQLITE_OK);
  return db;
}
