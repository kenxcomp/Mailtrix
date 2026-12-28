import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { payloadHash } from '../../src/approval/hash.ts';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { FakeClock, FakeZone, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { createPhase2Home } from '../support/phase2-home.ts';
import { createPhase3Home, PHASE3 } from '../support/phase3-home.ts';
import { tempDir } from '../support/system.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { mailboxServer } from './harness.ts';
import { digest, hub } from './hub-harness.ts';
import { bounded, code, outgoing, sql } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

test('MIG-06 a populated v3 home keeps its rows, continues queued work byte for byte and removes its backups with the account', bounded, async (t) => {
  const root = tempDir(t);
  const home = join(root, 'home');
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const { server, cert } = await mailboxServer(t);
  const smtp = await FakeSmtpServer.start({ ...cert, security: 'tls', user: server.user, password: server.password });
  t.after(() => smtp.stop());
  const legacy = { home, server, trustedCertPem: cert.cert, credentials, now: clock.now() };
  const { tables } = createPhase3Home({ ...legacy, smtp });
  for (const version of [1, 2]) {
    const older = { ...legacy, home: join(root, `v${version}`), credentials: new MemoryCredentialStore() };
    if (version === 1) createPhase1Home(older.home, server, cert.cert, older.now, older.credentials);
    else createPhase2Home(older);
    copyFileSync(join(older.home, 'mailtrix.db'), join(home, `mailtrix.v${version}.backup.db`));
  }
  const notifier = new RecordingNotifier();
  const deps = { home, clock, credentials, zone: new FakeZone('UTC').read, kenotexDir: join(root, 'Kenotex'), http: new VendorNet(t, clock).transport };
  const services = createServices(deps);
  t.after(() => services.close());
  using db = sql(home);
  for (const [table, rows] of Object.entries(tables)) {
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]!).map((name) => `"${name}"`).join(', ');
    const flatten = (entries: object[]) => entries.map((row) => JSON.stringify(row)).sort();
    const now = new Set(flatten(db.prepare(`SELECT ${columns} FROM "${table}"`).all()));
    for (const row of flatten(rows)) assert.ok(now.has(row), `${table} lost or rewrote a v3 row`);
  }
  const engine = await createEngine({ ...deps, notifier, random: () => 0.5 });
  t.after(() => engine.stop());
  await engine.runOnce({ force: true });
  assert.deepEqual(server.mailbox('Drafts').messages.map(({ source }) => digest(source)), [PHASE3.savedMimeSha256]);
  assert.equal(db.prepare("SELECT state FROM notifications WHERE topic='approval_waiting'").get()?.state, 'sent');
  const sent = await services.approvals.approve(PHASE3.request, code);
  assert.equal(sent.state, 'done');
  assert.deepEqual(smtp.deliveries.map(({ data }) => digest(data)), [PHASE3.requestMimeSha256]);
  const backups = [1, 2, 3].map((version) => join(home, `mailtrix.v${version}.backup.db`));
  for (const [index, path] of backups.entries()) {
    assert.ok(existsSync(path), `backup v${index + 1}`);
    if (index === 2) assert.equal(statSync(path).mode & 0o777, 0o600);
    using backup = new DatabaseSync(path, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, index + 1);
  }
  await engine.stop();
  await services.accounts.remove('primary');
  assert.deepEqual(backups.map(existsSync), [false, false, false]);
});

test('MIG-07 persistent SQL guards reject otherwise valid mutations and replacements', bounded, async (t) => {
  const r = await hub(t);
  const draft = await r.services.drafts.create(outgoing);
  await r.services.accounts.add({ ...r.account, id: 'other', address: 'elsewhere@example.test' }, r.password);
  using db = sql(r.home);
  db.exec('PRAGMA foreign_keys=ON');
  const rejects = (guard: string, illicit: string) => {
    assert.throws(() => db.exec(illicit), /constraint|cannot|exists|only|not |no such|stay|final/i, guard);
    db.exec('SAVEPOINT verify_guard');
    try {
      db.exec(`DROP TRIGGER ${guard}`);
      assert.doesNotThrow(() => db.exec(illicit), `${guard} must be what prevents the write`);
    } finally {
      db.exec('ROLLBACK TO verify_guard; RELEASE verify_guard');
    }
  };
  const revision = `INSERT INTO instruction_revisions (id, sha256, content, bytes, origin, restored_from, created_at) VALUES (99, '${'a'.repeat(64)}', 'x', 1, 'cli', NULL, 1)`;
  const file = `INSERT INTO attachment_files VALUES (1,'primary','${'b'.repeat(64)}','test.txt','text/plain',3,'file',1)`;
  const schedule = "INSERT INTO schedules(id,title,kind,cron,channel_ids,catch_up,enabled,cursor_at,created_at,updated_at) VALUES('audit','Audit','briefing','@daily','[\"native\"]','latest',1,1,1,1)";
  const run = "INSERT INTO schedule_runs(id,schedule_id,slot,trigger,state,schedule_json,created_at) VALUES(10,'audit',10,'cron','pending','{}',1)";
  const manual = "INSERT INTO schedule_runs(id,schedule_id,trigger,state,schedule_json,created_at) VALUES(11,'audit','manual','pending','{}',1)";
  const coverage = "INSERT INTO schedule_coverage VALUES('audit','primary',10)";
  const section = "INSERT INTO schedule_sections VALUES(10,'primary','template',NULL,1,'text','{}',10)";
  const delivery = "INSERT INTO schedule_deliveries(id,run_id,channel,state,created_at) VALUES(1,10,'native','pending',1)";
  const attach = `INSERT INTO draft_attachments VALUES('${draft.id}',0,1,NULL)`;
  db.exec([revision, file, schedule, run, manual, coverage, attach].join(';'));
  for (const [guard, insertion] of [
    ['instruction_revisions_insert', revision], ['attachment_files_insert', file],
    ['schedules_insert', schedule], ['schedule_runs_insert', run], ['schedule_runs_insert', manual],
    ['schedule_coverage_insert', coverage], ['draft_attachments_insert', attach],
  ] as const) rejects(guard, insertion.replace('INSERT', 'INSERT OR REPLACE'));
  rejects('instruction_revisions_no_update', 'UPDATE instruction_revisions SET created_at=2');
  rejects('instruction_revisions_keep', 'DELETE FROM instruction_revisions WHERE id=99');
  rejects('attachment_files_no_update', 'UPDATE attachment_files SET filename=\'changed\'');
  rejects('draft_attachments_no_update', 'UPDATE draft_attachments SET position=1');
  db.exec(file.replace("1,'primary'", "2,'other'").replace('b'.repeat(64), 'c'.repeat(64)));
  rejects('draft_attachments_insert', `INSERT INTO draft_attachments VALUES('${draft.id}',1,2,NULL)`);
  for (const mismatched of [{ accountId: 'other', filename: 'test.txt' }, { accountId: 'primary', filename: 'changed.txt' }]) {
    const approval = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', account_id: mismatched.accountId, action: 'send', actor: 'cli',
      target_message_id: null, target_key: null, recipients_json: '[]', subject: null, created_at: 1, expires_at: 2,
      content_json: JSON.stringify({ attachments: [{ sha256: 'b'.repeat(64), filename: mismatched.filename, mime_type: 'text/plain', size: 3, origin: 'file' }] }),
    };
    rejects('approval_requests_attachments', `INSERT INTO approval_requests(id,account_id,action,actor,recipients_json,content_json,created_at,expires_at,payload_sha256)
      VALUES('${approval.id}','${approval.account_id}','send','cli','[]','${approval.content_json}',1,2,'${payloadHash(approval)}')`);
  }
  rejects('drafts_attachments_update', `UPDATE drafts SET attach_original='all',attachments_state='wanted' WHERE id='${draft.id}'`);
  rejects('schedule_runs_update', 'UPDATE schedule_runs SET slot=20 WHERE id=10');
  rejects('schedule_runs_update', "UPDATE schedule_runs SET schedule_json='{\"changed\":1}' WHERE id=10");
  rejects('schedule_runs_update', "UPDATE schedule_runs SET state='done',finished_at=2 WHERE id=10");
  rejects('schedule_sections_insert', section);
  rejects('schedule_deliveries_insert', delivery);
  db.exec("UPDATE schedule_runs SET state='running',claim='first',claimed_until=999 WHERE id=10");
  db.exec(section);
  rejects('schedule_sections_insert', section.replace('INSERT', 'INSERT OR REPLACE'));
  rejects('schedule_sections_no_update', "UPDATE schedule_sections SET text='changed'");
  rejects('schedule_coverage_update', 'UPDATE schedule_coverage SET upto_message_id=9');
  db.exec("UPDATE schedule_runs SET state='done',finished_at=2,claim=NULL,claimed_until=NULL WHERE id=10");
  rejects('schedule_runs_update', "UPDATE schedule_runs SET state='pending',finished_at=NULL WHERE id=10");
  db.exec(delivery);
  rejects('schedule_deliveries_insert', delivery.replace('INSERT', 'INSERT OR REPLACE'));
  rejects('schedule_deliveries_update', "UPDATE schedule_deliveries SET channel='other'");
  r.services.drafts.discard(draft.id);
  assert.deepEqual(r.rows('SELECT * FROM draft_attachments'), []);
  rejects('draft_attachments_insert', attach);
});

test('MIG-07 the product MCP connection cannot write instruction, schedule or file rows or fake attachment readiness', bounded, async (t) => {
  const r = await hub(t);
  const source = await r.receive();
  const log = join(tempDir(t), 'probes.json');
  const base = `INSERT INTO drafts(id,account_id,kind,source_message_id,state,save_to,to_json,cc_json,subject,body_text,include_quote,created_by,created_at,updated_at,attach_original,attachments_state,attachments_error) VALUES ('33333333-3333-4333-8333-333333333333','primary','forward',${Number(source.id)},'ready','local','[]','[]','x','x',0,'mcp',1,1,'all',`;
  const denied = [
    'DELETE FROM instruction_revisions', 'DELETE FROM schedules', 'DELETE FROM attachment_files', 'DELETE FROM draft_attachments',
    base + "'ready',NULL)", base + "'failed','network_error')",
  ];
  const api = await writeMcp(t, r.home, [], `
    import { DatabaseSync } from 'node:sqlite';
    import { writeFileSync } from 'node:fs';
    const original = DatabaseSync.prototype.setAuthorizer;
    DatabaseSync.prototype.setAuthorizer = function (...args) {
      const result = original.apply(this, args);
      writeFileSync(${JSON.stringify(log)}, JSON.stringify(${JSON.stringify(denied)}.map((statement) => {
        this.exec('SAVEPOINT guard_probe');
        try { this.exec(statement); return false; }
        catch (error) { return /authorized|constraint|draft|only makes requests/i.test(error.message); }
        finally { this.exec('ROLLBACK TO guard_probe; RELEASE guard_probe'); }
      })));
      return result;
    };
  `);
  await api.call('create_draft', { account_id: 'primary', kind: 'new', to: outgoing.to, body: 'Allowed' });
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), denied.map(() => true));
});

for (const version of [1, 2] as const) {
  test(`MIG-06 a populated v${version} upgrade preserves ids, preferences and bytes and installs the instruction template`, bounded, async (t) => {
    const root = tempDir(t);
    const home = join(root, 'home');
    const { server, cert } = await mailboxServer(t);
    const clock = new FakeClock();
    const credentials = new MemoryCredentialStore();
    const legacy = { home, server, trustedCertPem: cert.cert, now: clock.now(), credentials };
    const { tables } = version === 1 ? createPhase1Home(home, server, cert.cert, clock.now(), credentials) : createPhase2Home(legacy);
    const services = createServices({ home, clock, credentials, zone: new FakeZone('UTC').read, kenotexDir: join(root, 'Kenotex') });
    t.after(() => services.close());
    using current = sql(home);
    using backup = new DatabaseSync(join(home, `mailtrix.v${version}.backup.db`), { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, version);
    for (const [table, rows] of Object.entries(tables)) {
      if (!rows.length) continue;
      const columns = Object.keys(rows[0]!).map((name) => `"${name}"`).join(', ');
      const flatten = (entries: object[]) => entries.map((row) => JSON.stringify(row)).sort();
      assert.deepEqual(flatten(backup.prepare(`SELECT ${columns} FROM "${table}"`).all()), flatten(rows), table);
      if (['accounts', 'messages', 'preferences', 'rules'].includes(table)) {
        assert.deepEqual(flatten(current.prepare(`SELECT ${columns} FROM "${table}"`).all()), flatten(rows), table);
      }
    }
    assert.equal(current.prepare('PRAGMA user_version').get()?.user_version, 5);
    assert.deepEqual(current.prepare('PRAGMA foreign_key_check').all(), []);
    const template = services.instructions.show();
    assert.equal(template.content, readFileSync(join(home, 'MAILTRIX.md'), 'utf8'));
    assert.equal(services.instructions.history()[0]?.origin, 'default');
  });
}
