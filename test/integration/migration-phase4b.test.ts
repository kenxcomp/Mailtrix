import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { HOME_FILES } from '../../src/domain/contracts/settings.ts';
import { payloadHash } from '../../src/approval/hash.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { createPhase2Home } from '../support/phase2-home.ts';
import { createPhase3Home, PHASE3 } from '../support/phase3-home.ts';
import { createPhase4Home, PHASE4 } from '../support/phase4-home.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { tempDir } from '../support/system.ts';
import { mailboxServer } from './harness.ts';
import { digest, hub } from './hub-harness.ts';
import { code, outgoing, sql } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

const timeout = { timeout: 25_000 };

async function legacy(t: TestContext) {
  const home = join(tempDir(t), 'home');
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const { server, cert } = await mailboxServer(t);
  const smtp = await FakeSmtpServer.start({ ...cert, security: 'tls', user: server.user, password: server.password });
  t.after(() => smtp.stop());
  const fixture = createPhase4Home({ home, credentials, server, smtp, trustedCertPem: cert.cert, now: clock.now() });
  return { ...fixture, home, clock, credentials, smtp, server };
}

const version = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()?.user_version;
const ddl = (db: DatabaseSync) => db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").all();
const flatten = (values: object[]) => values.map((value) => JSON.stringify(value)).sort();

test('MIG-08 v4 data, indexes, audit chain and MIME survive a backup and migration', timeout, async (t) => {
  const r = await legacy(t);
  const old = r.connect();
  const oldSchema = ddl(old);
  const oldChain = verifyChain(old);
  const oldSequences = old.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all();
  assert.equal(version(old), 4);
  assert.equal(oldChain.brokenAt, null);
  old.close();
  const services = createServices({ home: r.home, clock: r.clock, credentials: r.credentials, zone: () => 'UTC' });
  t.after(() => services.close());
  using db = sql(r.home);
  assert.equal(version(db), 5);
  for (const [table, rows] of Object.entries(r.tables)) {
    if (rows.length === 0) continue;
    const columns = Object.keys(rows[0]!).map((name) => `"${name}"`).join(', ');
    assert.deepEqual(flatten(db.prepare(`SELECT ${columns} FROM "${table}"`).all()), flatten(rows), table);
  }
  assert.deepEqual(db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(), oldSequences);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check), ['ok']);
  assert.deepEqual(verifyChain(db), oldChain);
  const current = ddl(db);
  for (const definition of oldSchema) assert.deepEqual(current.find(({ name }) => name === definition.name), definition, String(definition.name));
  const backupPath = join(r.home, HOME_FILES.upgradeBackupV4);
  assert.ok(existsSync(backupPath), 'missing version 4 backup');
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  using backup = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(version(backup), 4);
  const priorId = Number(db.prepare('SELECT max(id) AS id FROM audit_log').get()?.id);
  assert.equal((await services.approvals.approve(PHASE4.request, code)).state, 'done');
  assert.deepEqual(r.smtp.deliveries.map(({ data }) => digest(data)), [PHASE4.requestMimeSha256]);
  assert.equal(db.prepare('SELECT min(id) AS id FROM audit_log WHERE id>?').get(priorId)?.id, priorId + 1);
  assert.equal(services.audit.verify().ok, true);
  await services.accounts.remove('primary');
  assert.equal(existsSync(backupPath), false);
});

test('MIG-08 queued and interrupted operations, a waiting schedule run and the v4 draft resume', timeout, async (t) => {
  const r = await legacy(t);
  const legacyDb = r.connect();
  const queued = legacyDb.prepare("SELECT id, params_json FROM operations WHERE kind='save_draft'").get()!;
  const running = legacyDb.prepare("SELECT id, params_json FROM operations WHERE kind='label' AND state='pending'").get()!;
  legacyDb.prepare("UPDATE operations SET state='running', claim='fixture-old-claim', claimed_until=? WHERE id=?")
    .run(r.clock.now().getTime() - 1, running.id!);
  const waiting = legacyDb.prepare("SELECT id, schedule_json FROM schedule_runs WHERE schedule_id=? AND state='pending'").get(PHASE4.schedule)!;
  legacyDb.close();
  const net = new VendorNet(t, r.clock);
  const deps = { home: r.home, clock: r.clock, credentials: r.credentials, zone: () => 'UTC', http: net.transport };
  const engine = await createEngine({ ...deps, notifier: new RecordingNotifier() });
  t.after(() => engine.stop());
  const services = createServices(deps);
  t.after(() => services.close());
  using db = sql(r.home);
  const draft = services.drafts.get(PHASE4.draft);
  assert.equal(draft.attachments[0]?.sha256, digest(PHASE4.file.bytes));
  assert.deepEqual({ ...db.prepare('SELECT body_text, revision FROM drafts WHERE id=?').get(PHASE4.draft) },
    { body_text: PHASE4.text, revision: 2 });
  await engine.runOnce({ force: true });
  await r.clock.advance(5 * 60_000);
  await engine.runOnce({ force: true });
  for (const row of [queued, running]) {
    const result = db.prepare('SELECT state, params_json FROM operations WHERE id=?').get(row.id!)!;
    assert.equal(result.state, 'done');
    assert.equal(result.params_json, row.params_json);
  }
  assert.deepEqual(r.server.mailbox('Drafts').messages.map(({ source }) => digest(source)), [PHASE3.savedMimeSha256]);
  const scheduled = db.prepare('SELECT state, schedule_json FROM schedule_runs WHERE id=?').get(waiting.id!)!;
  assert.ok(scheduled.state === 'done' || scheduled.state === 'skipped', String(scheduled.state));
  assert.equal(scheduled.schedule_json, waiting.schedule_json);
  assert.equal(services.audit.verify().ok, true);
  assert.deepEqual(net.escaped, []);
});

test('MIG-08 interrupted upgrade rolls back and preserves a v4 backup', timeout, async (t) => {
  const r = await legacy(t);
  const interruption = new Error('fixture upgrade interruption');
  assert.throws(() => openDatabase(r.home, 'readwrite', MIGRATIONS, { checkpoint(name) {
    if (name === 'upgrade.before_commit') throw interruption;
  } }), (error) => error === interruption);
  using old = r.connect();
  assert.equal(version(old), 4);
  assert.equal(old.prepare("SELECT name FROM sqlite_schema WHERE name='chat_bots'").get(), undefined);
  const backupPath = join(r.home, HOME_FILES.upgradeBackupV4);
  assert.ok(existsSync(backupPath), 'a rollback must keep the backup');
  using upgraded = openDatabase(r.home, 'readwrite');
  assert.equal(version(upgraded), 5);
});

for (const table of ['audit_log', 'approval_requests'] as const) {
  test(`MIG-08 the upgrade rejects a valid rebuild that rewrites a row in ${table}`, timeout, async (t) => {
    const r = await legacy(t);
    const migration = MIGRATIONS[4]!;
    // Corrupt a copied row without violating DDL or constraints.
    const update = table === 'audit_log'
      ? "UPDATE audit_log_new SET detail_json='{}' WHERE id=(SELECT max(id) FROM audit_log_new);"
      : `UPDATE approval_requests_new SET subject='Rewritten during rebuild' WHERE id='${PHASE4.request}';`;
    const altered = migration.sql.replace(`DROP TABLE ${table};`, `${update}\nDROP TABLE ${table};`);
    assert.notEqual(altered, migration.sql);
    const migrations = [...MIGRATIONS.slice(0, 4), { ...migration, sql: altered }];
    assert.throws(() => { using db = openDatabase(r.home, 'readwrite', migrations); }, { code: 'schema_not_ready' });
    using original = r.connect();
    assert.equal(version(original), 4);
  });
}

test('MIG-08 a pre-existing broken chain remains visible across migration', timeout, async (t) => {
  const r = await legacy(t);
  const old = r.connect();
  const trigger = String(old.prepare("SELECT sql FROM sqlite_schema WHERE name='audit_log_no_update'").get()?.sql);
  old.exec("DROP TRIGGER audit_log_no_update; UPDATE audit_log SET detail_json='{}' WHERE id=(SELECT min(id) FROM audit_log);");
  old.exec(trigger);
  const expected = verifyChain(old);
  assert.notEqual(expected.brokenAt, null);
  old.close();
  using db = openDatabase(r.home, 'readwrite');
  assert.equal(version(db), 5);
  assert.deepEqual(verifyChain(db), expected);
});

test('MIG-09 SQL guards reject invalid mutations and trigger removal permits the same writes', timeout, async (t) => {
  const r = await hub(t);
  const draft = await r.services.drafts.create(outgoing);
  const revision = r.services.instructions.set('Guard fixture');
  await r.services.accounts.add({ ...r.account, id: 'other', address: 'other@example.test' }, r.password);
  using db = openDatabase(r.home, 'readwrite');
  const guard = (name: string, statement: string) => {
    assert.throws(() => db.exec(statement), /constraint|cannot|exists|only|not |no such|stay|final|grow|first|needs|waits|different|another|go with/i, name);
    db.exec('SAVEPOINT guard');
    try {
      db.exec(`DROP TRIGGER ${name}`);
      assert.doesNotThrow(() => db.exec(statement), name);
    } finally {
      db.exec('ROLLBACK TO guard; RELEASE guard');
    }
  };
  const bot = "INSERT INTO chat_bots (id,kind,credential_ref,identity_sha256,bot_name,bot_external_id,content,created_at) VALUES ('fixture','telegram','fixture-ref','" + digest('telegram:42') + "','Fixture','42','full',1)";
  db.exec("INSERT INTO credential_refs(ref,kind,state,updated_at) VALUES('fixture-ref','channel','active',1)");
  db.exec(bot);
  guard('chat_bots_insert', bot.replace('INSERT', 'INSERT OR REPLACE'));
  guard('chat_bots_identity', "UPDATE chat_bots SET bot_external_id='43'");
  guard('chat_bots_enable', 'UPDATE chat_bots SET enabled=1, enabled_at=1');
  db.exec("INSERT INTO chat_bot_accounts VALUES('fixture','primary',0); INSERT INTO chat_allowed VALUES('fixture','user','42'),('fixture','chat','42');");
  guard('chat_bot_accounts_no_update', 'UPDATE chat_bot_accounts SET position=1');
  guard('chat_allowed_no_update', "UPDATE chat_allowed SET external_id='43' WHERE kind='user'");
  guard('chat_bots_revision', 'UPDATE chat_bots SET revision=revision-1');
  db.exec("UPDATE chat_bots SET enabled=1, enabled_at=1");
  db.exec("INSERT INTO chat_conversations(id,bot_id,chat_id,user_id,chat_type,account_id,created_at) VALUES(1,'fixture','42','42','private','primary',1), (2,'fixture','42','99','private','primary',1)");
  guard('chat_conversations_identity', "UPDATE chat_conversations SET chat_id='43' WHERE id=1");
  guard('chat_conversations_draft_account', `UPDATE chat_conversations SET draft_id='${draft.id}' WHERE id=1`);
  guard('drafts_via_chat', `UPDATE drafts SET via_chat=1 WHERE id='${draft.id}'`);
  assert.throws(() => db.exec(`UPDATE drafts SET typed_json='[]' WHERE id='${draft.id}'`), /constraint/i);
  assert.throws(() => db.exec(`UPDATE instruction_revisions SET via_chat=1 WHERE id=${revision.revision}`), /cannot change/i);
  const inbox = "INSERT INTO chat_inbox(id,bot_id,external_key,conversation_id,sent_at,received_at,payload_json,state) VALUES(1,'fixture','first',1,2,2,'{}','waiting')";
  guard('chat_inbox_insert', inbox.replace("'first',1", "'first',2"));
  db.exec(inbox);
  guard('chat_inbox_update', "UPDATE chat_inbox SET external_key='other'");
  assert.throws(() => db.exec("UPDATE chat_inbox SET state='done'"), /constraint/i);
  const entry = "INSERT INTO chat_entries(conversation_id,account_id,at,role,text,has_mail,is_typed) VALUES(1,'primary',2,'user','fixture',0,1)";
  guard('chat_entries_insert', entry.replace("'primary'", "'other'"));
  db.exec(entry);
  guard('chat_entries_no_update', "UPDATE chat_entries SET text='changed'");
  assert.throws(() => db.exec("UPDATE drafts SET via_chat=2"), /constraint|cannot change/i);
  const id = '00000000-0000-4000-8000-000000000001';
  db.prepare(`INSERT INTO chat_confirmations(id,conversation_id,account_id,bot_revision,kind,content_json,sha256,preview_sha256,state,created_at)
    SELECT ?,1,'primary',revision,'request','{}',?,?,'preparing',2 FROM chat_bots`).run(id, digest('a'), digest('b'));
  guard('chat_confirmations_update', "UPDATE chat_confirmations SET content_json='{\"changed\":true}'");
  guard('chat_confirmations_no_delete', 'DELETE FROM chat_confirmations');
  assert.throws(() => db.exec("UPDATE chat_confirmations SET state='waiting'"), /constraint/i);
  await r.policy('triage_actions');
  const source = await r.receive({ subject: 'Guarded approval fixture' });
  const originalId = r.services.mail.archive(source.id).approvalId;
  const request = { ...db.prepare('SELECT * FROM approval_requests WHERE id=?').get(originalId),
    id: '00000000-0000-4000-8000-000000000099', actor: 'chat' } as unknown as Parameters<typeof payloadHash>[0];
  const hash = payloadHash(request);
  db.prepare(`INSERT INTO approval_requests(id,account_id,action,actor,target_message_id,target_key,recipients_json,subject,content_json,created_at,expires_at,payload_sha256)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(request.id, request.account_id, request.action, request.actor, request.target_message_id, request.target_key,
      request.recipients_json, request.subject, request.content_json, request.created_at, request.expires_at, hash);
  const link = `INSERT INTO chat_confirmation_requests VALUES('${id}',0,'${request.id}')`;
  guard('chat_confirmation_requests_insert', link.replace(request.id, originalId));
  db.exec(link);
  guard('chat_confirmation_requests_no_update', 'UPDATE chat_confirmation_requests SET position=1');
  guard('chat_confirmation_requests_no_delete', 'DELETE FROM chat_confirmation_requests');
  guard('approval_decisions_confirmation', `INSERT INTO approval_decisions VALUES('${request.id}','approved','${hash}',3)`);
  const outbox = `INSERT INTO chat_outbox(id,conversation_id,confirmation_id,text,state,attempts,created_at) VALUES(1,1,'${id}','fixture','pending',0,3)`;
  guard('chat_outbox_insert', outbox.replace('VALUES(1,1,', 'VALUES(1,2,'));
  db.exec(outbox);
  guard('chat_outbox_update', "UPDATE chat_outbox SET text='changed'");
  const file = "INSERT INTO attachment_files VALUES(1,'other','" + digest('bytes') + "','fixture.txt','text/plain',5,'file',1)";
  db.exec(file);
  guard('chat_files_insert', "INSERT INTO chat_files VALUES(1,1,'primary',1,1)");
  assert.throws(() => db.exec("INSERT INTO operations(account_id,kind,state,created_at) VALUES('primary','move','pending',1)"), /constraint/i);
  db.exec("UPDATE chat_confirmations SET state='ended', reason='rejected', decided_at=3");
  guard('chat_confirmations_update', 'UPDATE chat_confirmations SET decided_at=4');
  await r.services.accounts.remove('primary');
  assert.equal(db.prepare('SELECT enabled FROM chat_bots').get()?.enabled, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM chat_confirmations').get()?.n, 0);
});

test('MIG-09 MCP rejects chat table access on its database connections', timeout, async (t) => {
  const r = await hub(t);
  // Observe the authorizer using a harmless query before forwarding each
  // connection's first normal tool query.
  const tables = r.rows("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'chat_%'").map(({ name }) => name);
  assert.ok(tables.length > 0);
  const preload = `
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    const seen = new WeakSet();
    DatabaseSync.prototype.prepare = function (statement) {
      if (!seen.has(this) && /\\b(?:accounts|approval_requests)\\b/.test(statement)) {
        seen.add(this);
        for (const table of ${JSON.stringify(tables)}) {
          let readable = false;
          try { prepare.call(this, 'SELECT * FROM "' + table + '" LIMIT 0').all(); readable = true; }
          catch (error) { if (!/prohibited|authorized/i.test(String(error))) throw error; }
          if (readable) throw new Error('MCP can read chat tables');
        }
        if (/approval_requests/.test(statement)) {
          this.exec('SAVEPOINT chat_fixture_guard');
          let written = false;
          try {
            this.exec("INSERT INTO audit_log(at,actor,event,detail_json) VALUES(1,'chat','draft.created','{}')");
            written = true;
          } catch (error) {
            if (!/only makes requests|prohibited|authorized|readonly/i.test(String(error))) throw error;
          } finally {
            this.exec('ROLLBACK TO chat_fixture_guard; RELEASE chat_fixture_guard');
          }
          if (written) throw new Error('MCP inserted a chat audit actor');
        }
      }
      return prepare.call(this, statement);
    };
  `;
  const api = await writeMcp(t, r.home, ['primary'], preload);
  const read = await api.raw('list_accounts', {});
  assert.equal(read.isError ?? false, false, JSON.stringify(read.content));
  await api.call('list_approvals', {});
  const draft = await api.call('create_draft', { account_id: 'primary', kind: 'new', body: 'MCP write fixture', to: outgoing.to });
  assert.deepEqual(r.rows('SELECT created_by, via_chat FROM drafts WHERE id=?', draft.id), [{ created_by: 'mcp', via_chat: 0 }]);
});

for (const from of [1, 2, 3] as const) {
  test(`MIG-08 populated version ${from} upgrades to v5 with existing data and an intact chain`, timeout, async (t) => {
    const { server, cert } = await mailboxServer(t);
    const home = join(tempDir(t), 'home');
    const clock = new FakeClock();
    const credentials = new MemoryCredentialStore();
    const smtp = await FakeSmtpServer.start({ ...cert, security: 'tls', user: server.user, password: server.password });
    t.after(() => smtp.stop());
    const options = { home, server, trustedCertPem: cert.cert, credentials, now: clock.now(), smtp };
    if (from === 1) createPhase1Home(home, server, cert.cert, clock.now(), credentials);
    else if (from === 2) createPhase2Home(options);
    else createPhase3Home(options);
    const ids = (db: DatabaseSync) => Object.fromEntries(['accounts', 'messages', 'rules', 'audit_log'].map((table) => [
      table, db.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map(({ id }) => id),
    ]));
    const before = (() => { using db = sql(home); return ids(db); })();
    using db = openDatabase(home, 'readwrite');
    assert.equal(version(db), 5);
    assert.deepEqual(ids(db), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(verifyChain(db).brokenAt, null);
  });
}
