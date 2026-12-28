import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { denyChats } from '../../src/storage/chat-guard.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { openRequestWriter } from '../../src/storage/request-writer.ts';
import { tempDir } from '../support/system.ts';

function connections(t: TestContext): { own: DatabaseSync; reader: DatabaseSync; writer: DatabaseSync } {
  const home = join(tempDir(t), 'home');
  mkdirSync(home);
  const own = openDatabase(home, 'readwrite');
  const [reader, writer] = [denyChats(openDatabase(home, 'readonly')), openRequestWriter(home)];
  t.after(() => { for (const db of [own, reader, writer]) db.close(); });
  return { own, reader, writer };
}

test('neither connection of the MCP server reads a table of the chats', (t) => {
  const { own, reader, writer } = connections(t);
  const tables = own.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'chat\\_%' ESCAPE '\\'").all().map(({ name }) => String(name));
  assert.ok(tables.length >= 10, tables.join());
  for (const db of [reader, writer]) {
    for (const table of tables) {
      for (const sql of [`SELECT * FROM ${table}`, `SELECT count(*) FROM ${table.toUpperCase()}`, `SELECT 1 WHERE EXISTS (SELECT 1 FROM ${table})`]) assert.throws(() => db.prepare(sql), /prohibited|not authorized/, sql);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()!['n'], 0);
  }
});

test('a client of the MCP server cannot make a draft look like one from a chat', (t) => {
  const { own, writer } = connections(t);
  own.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('r', 'imap', 'active', 0)");
  own.exec("INSERT INTO accounts (id, generation, credential_ref, label, provider, address, host, port, tls_mode, username, poll_seconds, egress_policy, created_at) VALUES ('a', 'g', 'r', 'a', 'imap', 'me@corp.test', 'h', 993, 'tls', 'u', 60, 'local_only', 1)");
  const insert = (more: Record<string, string | number>) => {
    const row = { id: `00000000-0000-4000-8000-00000000000${Object.keys(more).length}`, account_id: 'a', kind: 'new', state: 'ready', revision: 1, save_to: 'local', to_json: '["b@corp.test"]', cc_json: '[]', subject: 's', body_text: 'x', include_quote: 0, engine: 'given', created_by: 'mcp', created_at: 1, updated_at: 1, ...more };
    writer.prepare(`INSERT INTO drafts (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row));
  };
  assert.throws(() => insert({ via_chat: 1 }));
  assert.throws(() => insert({ via_chat: 1, created_by: 'cli' }));
  assert.throws(() => insert({ typed_json: '["b@corp.test"]' }), /only makes requests/);
  assert.throws(() => insert({ has_mail: 1 }), /only makes requests/);
  insert({});
  // An insert does not open the way for a query, in the same statement or after it.
  for (const sql of ['SELECT draft_id FROM chat_conversations', 'SELECT rowid FROM chat_conversations', "INSERT INTO audit_log (at, actor, event) SELECT id, 'mcp', draft_id FROM chat_conversations",
    "INSERT INTO audit_log (at, actor, event) VALUES (1, 'mcp', (SELECT draft_id FROM chat_conversations))",
    "INSERT INTO audit_log (at, actor, event) VALUES (1, 'mcp', EXISTS (SELECT 1 FROM chat_bots))", "INSERT INTO audit_log (at, actor, event) VALUES (1, 'mcp', 'draft.created') RETURNING (SELECT count(*) FROM chat_bots)"]) assert.throws(() => writer.prepare(sql), /prohibited|not authorized/, sql);
  assert.equal(own.prepare('SELECT via_chat FROM drafts').get()!['via_chat'], 0);
});
