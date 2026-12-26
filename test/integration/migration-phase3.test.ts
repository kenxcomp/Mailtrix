import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { runDaemon, syncOnce } from '../../src/daemon/run.ts';
import { simpleParser } from 'mailparser';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { createPhase2Home } from '../support/phase2-home.ts';
import { eventually, runCli, tempDir } from '../support/system.ts';
import { cycle, mailboxServer, sourceFetch } from './harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';
import { bounded, code, day, sql, writeRig } from './write-harness.ts';

async function legacyRig(t: TestContext, version: 1 | 2, withOAuth = false) {
  const root = tempDir(t);
  const home = join(root, 'home');
  const { server, cert } = await mailboxServer(t);
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const net = new VendorNet(t, clock);
  const oauth = withOAuth ? await FakeOAuth.start(net, 'gmail', clock) : undefined;
  const gmail = oauth ? await FakeGmail.start(net, oauth, clock) : undefined;
  const previous = version === 1 ? createPhase1Home(home, server, cert.cert, clock.now(), credentials)
    : createPhase2Home({ home, server, trustedCertPem: cert.cert, now: clock.now(), credentials, ...(gmail && oauth ? { gmail: { api: gmail, oauth } } : {}) });
  return { previous, home, server, cert, clock, credentials, gmail, oauth, http: net.transport, kenotexDir: join(root, 'Kenotex') };
}

test('MIG-04 populated v1 and v2 homes preserve their rows and get versioned private backups', bounded, async (t) => {
  for (const version of [1, 2] as const) {
    await t.test(`version ${version}`, bounded, async (sub) => {
      const r = await legacyRig(sub, version, version === 2);
      const prior = join(r.home, 'mailtrix.v1.backup.db');
      if (version === 2) {
        const earlier = await legacyRig(sub, 1);
        copyFileSync(join(earlier.home, 'mailtrix.db'), prior);
      }
      const services = createServices(r);
      sub.after(() => services.close());
      using db = sql(r.home);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      for (const table of ['accounts', 'messages', 'rules', 'notifier_channels', 'notifications', 'audit_log']) {
        const existing = r.previous.tables[table] ?? [];
        // Phase 2 intentionally removed notification rows addressed to 'none'
        // and normalized the native channel keys while keeping the other ids.
        const old = version === 1 && table === 'notifications'
          ? existing.filter(({ channel }) => channel !== 'none').map((row) => ({
            ...row, channel: 'native',
            dedup_key: String(row.dedup_key).endsWith(':macos') ? String(row.dedup_key).replace(/:macos$/, ':native')
              : String(row.dedup_key) + ':native',
          })) : existing;
        if (!old.length) continue;
        const columns = Object.keys(old[0]!).join(', ');
        const flatten = (data: object[]) => data.map((row) => JSON.stringify(row)).sort();
        assert.deepEqual(flatten(db.prepare(`SELECT ${columns} FROM ${table}`).all()), flatten(old), table);
      }
      assert.ok(services.accounts.list().every(({ id }) => services.accounts.writeSettings(id).policy === 'read_only'));
      const backupPath = join(r.home, `mailtrix.v${version}.backup.db`);
      assert.ok(existsSync(backupPath), 'the source version has its own backup');
      assert.equal(statSync(backupPath).mode & 0o777, 0o600);
      assert.ok(existsSync(prior));
      using backup = new DatabaseSync(backupPath, { readOnly: true });
      assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, version);
      const notifier = new RecordingNotifier();
      const engine = await createEngine({ ...r, notifier, random: () => 0.5 });
      sub.after(() => engine.stop());
      await cycle(engine);
      assert.equal(r.server.commands.filter(sourceFetch).length, 0);
      assert.equal(r.gmail?.host.count(({ url }) => url.searchParams.get('format') === 'raw') ?? 0, 0);
      const original = notifier.delivered.length;
      await cycle(engine);
      assert.equal(notifier.delivered.length, original);
    });
  }
});

test('MIG-05 SQL guards reject mutation, replacement, wrong ownership and invalid operation transitions', bounded, async (t) => {
  const r = await writeRig(t);
  const source = await r.receive();
  await r.services.accounts.add({ ...r.account, id: 'other', address: 'other@example.test' }, r.password);
  using db = sql(r.home);
  const hash = 'a'.repeat(64);
  const approved = randomUUID();
  const rejected = randomUUID();
  const request = (id: string, kind: string, account: string, message: number | null, replace = false) =>
    db.prepare(`INSERT ${replace ? 'OR REPLACE ' : ''}INTO approval_requests VALUES (?, ?, ?, 'cli', ?, NULL, '[]', NULL, '{}', 1, 2, ?)`).run(id, account, kind, message, hash);
  request(approved, 'send', 'primary', null);
  request(rejected, 'label', 'primary', Number(source.id));
  const decide = (id: string, decision: string, payloadHash: string, replace = false) =>
    db.prepare(`INSERT ${replace ? 'OR REPLACE ' : ''}INTO approval_decisions VALUES (?, ?, ?, 1)`).run(id, decision, payloadHash);
  assert.throws(() => decide(approved, 'approved', 'b'.repeat(64)));
  assert.throws(() => decide(randomUUID(), 'approved', hash));
  decide(approved, 'approved', hash);
  decide(rejected, 'rejected', hash);
  assert.throws(() => decide(approved, 'approved', hash, true));
  assert.throws(() => request(approved, 'send', 'primary', null, true));
  assert.throws(() => request(randomUUID(), 'label', 'other', Number(source.id)));
  for (const statement of [
    "UPDATE approval_requests SET expires_at=10", "DELETE FROM approval_requests",
    "UPDATE approval_decisions SET decision='rejected'", "DELETE FROM approval_decisions",
  ]) assert.throws(() => db.exec(statement));

  const operation = (kind: string, approval: string | null, account = 'primary', id: number | null = null) =>
    db.prepare(`INSERT OR REPLACE INTO operations (id, account_id, kind, approval_id, state, claim, claimed_until, created_at)
      VALUES (?, ?, ?, ?, 'running', 'claim', 100, 1)`).run(id, account, kind, approval);
  for (const kind of ['send', 'forward', 'delete', 'archive', 'quarantine', 'label', 'kenotex_todo', 'kenotex_event', 'save_draft']) {
    assert.throws(() => operation(kind, null), kind);
  }
  assert.throws(() => operation('label', rejected));
  assert.throws(() => operation('forward', approved));
  assert.throws(() => operation('send', approved, 'other'));
  operation('send', approved, 'primary', 101);
  assert.throws(() => operation('send', approved, 'primary', 102));
  assert.throws(() => db.exec('DELETE FROM operations WHERE id = 101'));
  for (const assignment of ["kind='forward'", "account_id='other'", "message_id=1", "claim='different'", "rule_authorization='another'"]) {
    assert.throws(() => db.exec(`UPDATE operations SET ${assignment} WHERE id = 101`), assignment);
  }
  db.exec("UPDATE operations SET params_json='{}', dispatched_at=2 WHERE id=101");
  assert.throws(() => db.exec("UPDATE operations SET params_json='{\"another\":1}' WHERE id=101"));
  assert.throws(() => db.exec('UPDATE operations SET dispatched_at=3 WHERE id=101'));
  db.exec("UPDATE operations SET state='done', outcome='done', finished_at=3 WHERE id=101");
  assert.throws(() => db.exec("UPDATE operations SET state='unknown', outcome='unknown' WHERE id=101"));

  const draft = randomUUID();
  const insertDraft = (id: string, account: string, message: number, replace = false) =>
    db.prepare(`INSERT ${replace ? 'OR REPLACE ' : ''}INTO drafts (id, account_id, kind, source_message_id, state, save_to, to_json, cc_json, subject, body_text,
      include_quote, created_by, rule_id, rule_authorization, created_at, updated_at)
      VALUES (?, ?, 'reply', ?, 'ready', 'local', '[]', '[]', 'Subject', 'Body', 1, 'rule', 123, 'auth', 1, 1)`).run(id, account, message);
  insertDraft(draft, 'primary', Number(source.id));
  assert.throws(() => insertDraft(draft, 'primary', Number(source.id), true));
  assert.throws(() => insertDraft(randomUUID(), 'primary', Number(source.id), true));
  assert.throws(() => insertDraft(randomUUID(), 'other', Number(source.id)));
  const save = (id: number, replace: boolean) => db.prepare(`INSERT ${replace ? 'OR REPLACE ' : ''}INTO operations
    (id, account_id, kind, draft_id, dedup_key, state, created_at) VALUES (?, 'primary', 'save_draft', ?, 'save-key', 'pending', 1)`).run(id, draft);
  save(200, false);
  assert.throws(() => save(201, true));
  assert.throws(() => db.exec("INSERT OR REPLACE INTO operations (id, account_id, kind, rule_id, rule_authorization, state, created_at) VALUES (200,'primary','archive',123,'auth','pending',1)"));
  assert.throws(() => db.exec('UPDATE operations SET dispatched_at = 2 WHERE id = 200'));
  db.prepare('DELETE FROM drafts WHERE id = ?').run(draft);
  assert.ok(db.prepare('SELECT id FROM operations WHERE id = 200').get());

  const rule = r.services.rules.add({ name: 'Legacy rule', match: { subject_contains: 'x' }, action: { mute: true } });
  for (const assignment of ["enabled=1-enabled", "match_json='{\"subject_contains\":\"z\"}'", "action_json='{\"mute\":false}'"]) {
    db.prepare("UPDATE rules SET authorization='auth' WHERE id=?").run(Number(rule));
    db.prepare(`UPDATE rules SET ${assignment} WHERE id=?`).run(Number(rule));
    assert.equal(db.prepare('SELECT authorization FROM rules WHERE id=?').get(Number(rule))?.authorization, null);
  }
  db.exec("INSERT INTO operations (account_id, kind, rule_id, rule_authorization, state, created_at) SELECT 'primary','archive',id,'auth','pending',1 FROM rules");
  r.services.rules.remove(rule);
  assert.ok(db.prepare("SELECT id FROM operations WHERE kind='archive'").get());
  assert.throws(() => db.exec("INSERT OR REPLACE INTO audit_log SELECT * FROM audit_log WHERE id=(SELECT max(id) FROM audit_log)"));
  assert.throws(() => db.exec("INSERT INTO audit_log (id,at,actor,event,detail_json) VALUES (0,1,'cli','probe','{}')"));
  assert.throws(() => db.exec('UPDATE audit_log SET at=0'));
  assert.throws(() => db.exec('DELETE FROM audit_log'));

  // Transaction-local mutation proof. The same request update succeeds when its guard is absent.
  db.exec('SAVEPOINT probe; DROP TRIGGER approval_requests_no_update');
  assert.throws(
    () => assert.throws(() => db.exec('UPDATE approval_requests SET expires_at=10')),
    { code: 'ERR_ASSERTION', message: 'Missing expected exception.' },
  );
  db.exec('ROLLBACK TO probe; RELEASE probe');
  assert.throws(() => db.exec('UPDATE approval_requests SET expires_at=10'));
  await r.services.accounts.remove('primary');
  for (const table of ['drafts', 'approval_requests', 'approval_decisions', 'operations']) {
    assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(), []);
  }
  assert.ok(db.prepare("SELECT id FROM audit_log WHERE account_id='primary'").get());
});

test('AUD-02 legacy audit rows become covered on the next write and edited history is detected', bounded, async (t) => {
  for (const [name, tamper] of [
    ['changed', "UPDATE audit_log SET detail_json='{\"changed\":true}' WHERE id=1"],
    ['removed', 'DELETE FROM audit_log WHERE id=1'],
    ['inserted', "INSERT INTO audit_log (id,at,actor,event,detail_json) VALUES (99,1,'cli','preference.added','{}')"],
    ['swapped', 'UPDATE audit_log SET id=-1 WHERE id=1; UPDATE audit_log SET id=1 WHERE id=2; UPDATE audit_log SET id=2 WHERE id=-1'],
  ] as const) {
    await t.test(name, bounded, async (sub) => {
      const r = await legacyRig(sub, 2);
      using old = r.previous.connect();
      const services = createServices(r);
      sub.after(() => services.close());
      assert.equal(services.audit.verify().ok, true);
      if (name === 'inserted') old.exec("INSERT INTO audit_log (id,at,actor,event,detail_json) VALUES (100,1,'cli','preference.added','{}')");
      for (let index = 0; index < 2; index += 1) {
        old.prepare("INSERT INTO audit_log (at, actor, event, detail_json) VALUES (?, 'cli', 'preference.added', '{}')").run(r.clock.now().getTime());
        assert.ok(services.audit.verify().uncovered > 0);
        await services.drafts.create({ accountId: 'primary', kind: 'new', to: ['alice@example.test'], body: 'Chain new row' });
        assert.equal(services.audit.verify().uncovered, 0);
      }
      assert.ok(services.audit.verify().covered_through);
      old.exec('DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete; DROP TRIGGER audit_log_order; DROP TRIGGER audit_log_last');
      old.exec(tamper);
      const verified = services.audit.verify();
      assert.equal(verified.ok, false);
      assert.ok(verified.broken_at);
    });
  }
});

test('AUD-03 removal recorded by a previous-version writer invalidates its backup at the next opening', bounded, async (t) => {
  const r = await legacyRig(t, 2);
  using previous = r.previous.connect();
  createServices(r).close();
  const backup = join(r.home, 'mailtrix.v2.backup.db');
  assert.ok(existsSync(backup));
  // As the previous version does, the removal reads the account first in its transaction. That also renews the cached schema.
  previous.exec('BEGIN IMMEDIATE');
  assert.ok(previous.prepare("SELECT id FROM accounts WHERE id='primary'").get());
  previous.exec("DELETE FROM accounts WHERE id='primary'; INSERT INTO audit_log (at,actor,event,account_id,detail_json) VALUES (1,'cli','account.removed','primary','{}'); COMMIT");
  const reopened = createServices(r);
  t.after(() => reopened.close());
  assert.equal(existsSync(backup), false);
  assert.ok(!reopened.accounts.list().some(({ id }) => id === 'primary'));
  assert.equal(reopened.audit.verify().ok, true);
});

test('AUD-03 a legacy rule update ends queued operations and drafts even after a new authorization', bounded, async (t) => {
  const r = await writeRig(t);
  const source = await r.receive();
  await r.policy('triage_actions');
  const rule = await r.services.rules.addConfirmed({
    name: 'Legacy rule', match: { subject_contains: 'Legacy job' },
    action: { archive: true, draft: { kind: 'reply', intent: 'Old notes' } },
  }, async () => 'Legacy rule');
  using old = sql(r.home);
  const stored = old.prepare('SELECT authorization FROM rules WHERE id=?').get(Number(rule));
  assert.equal(typeof stored?.authorization, 'string');
  const at = r.clock.now().getTime();
  old.prepare(`INSERT INTO operations (account_id,kind,rule_id,rule_authorization,message_id,state,not_before,created_at)
    VALUES ('primary','archive',?,?,?,'pending',?,?)`).run(Number(rule), String(stored?.authorization), Number(source.id), at, at);
  old.prepare(`INSERT INTO drafts (id,account_id,kind,source_message_id,state,save_to,to_json,cc_json,subject,body_text,include_quote,
      intent,created_by,rule_id,rule_authorization,created_at,updated_at)
    VALUES (?,'primary','reply',?,'generating','local','[]','[]','Legacy job','',0,'Old notes','rule',?,?,?,?)`)
    .run(randomUUID(), Number(source.id), Number(rule), String(stored?.authorization), at, at);
  old.prepare('UPDATE rules SET enabled=0 WHERE id=?').run(Number(rule));
  old.prepare('UPDATE rules SET enabled=1 WHERE id=?').run(Number(rule));
  assert.equal(old.prepare('SELECT authorization FROM rules WHERE id=?').get(Number(rule))?.authorization, null);
  await r.run();
  assert.deepEqual(r.changes(), []);
  await r.services.rules.enableConfirmed(rule, async () => 'Legacy rule');
  await r.run();
  assert.deepEqual(r.rows("SELECT state FROM operations WHERE rule_id=?", Number(rule)), [{ state: 'failed' }]);
  assert.deepEqual(r.rows("SELECT state FROM drafts WHERE rule_id=?", Number(rule)), [{ state: 'discarded' }]);
  assert.deepEqual(r.changes(), []);
});

test('DRAFT-01 legacy mail keeps a usable reply with its original sender and subject', bounded, async (t) => {
  const r = await legacyRig(t, 1);
  const services = createServices(r);
  t.after(() => services.close());
  using db = sql(r.home);
  const stored = db.prepare("SELECT id, subject, from_address FROM messages WHERE subject = 'phase one delivered'").get();
  assert.ok(stored);
  const draft = await services.drafts.create({ accountId: 'primary', kind: 'reply', messageId: String(stored.id), body: 'Legacy reply' });
  assert.deepEqual(draft.to, [stored.from_address]);
  assert.equal(draft.subject, `Re: ${stored.subject}`);
  assert.match(draft.body ?? '', /Legacy reply/);
  const smtp = await FakeSmtpServer.start({ ...r.cert, security: 'tls', user: r.server.user, password: r.server.password });
  t.after(() => smtp.stop());
  await services.accounts.setSmtp('primary', { host: smtp.host, port: smtp.port, tlsMode: 'tls', username: r.server.user, trustedCertPem: r.cert.cert, sentCopy: 'server' });
  await services.accounts.setWritePolicy('primary', 'gated_send', { confirm: async () => 'primary' });
  const { approvalId } = services.drafts.send(draft.id);
  const preview = services.approvals.show(approvalId);
  assert.deepEqual(preview.warnings.find(({ code }) => code === 'reply_to_unknown'), { code: 'reply_to_unknown', values: [] });
  assert.equal((await services.approvals.approve(approvalId, code)).state, 'done');
  const parsed = await simpleParser(smtp.deliveries[0]!.data);
  assert.equal(parsed.inReplyTo, '<p1-delivered@example.test>');
  assert.deepEqual([parsed.references].flat(), ['<p1-delivered@example.test>']);

});

test('MIG-04 doctor reports both backup versions and the daemon ages both on the injected clock', bounded, async (t) => {
  const r = await legacyRig(t, 2);
  const earlier = await legacyRig(t, 1);
  const paths = [1, 2].map((version) => join(r.home, `mailtrix.v${version}.backup.db`));
  copyFileSync(join(earlier.home, 'mailtrix.db'), paths[0]!);
  const services = createServices(r);
  t.after(() => services.close());
  assert.ok(paths.every(existsSync));
  for (const path of paths) utimesSync(path, r.clock.now(), r.clock.now());
  const debug = await runCli(isolatedEnv(r.home), ['doctor']);
  for (const version of [1, 2]) assert.match(debug.stdout + debug.stderr, new RegExp(`backup: .*of version ${version}\\b`));
  const deps = { ...r, notifier: new RecordingNotifier() };
  await r.clock.advance(13 * day);
  await syncOnce(deps);
  assert.ok(paths.every(existsSync));
  const stop = new AbortController();
  const ready = Promise.withResolvers<void>();
  const daemon = runDaemon({ ...deps, logger: { log(_level, event) { if (event === 'daemon.started') ready.resolve(); } } }, stop.signal);
  void daemon.catch(() => {});
  try {
    await Promise.race([ready.promise, daemon.then(() => assert.fail('Daemon exited before backup maintenance'))]);
    // One jump: stepping through two days of one-minute ticks takes half a minute, and MIG-02 already does it.
    await r.clock.jump(2 * day);
    await eventually(() => paths.every((path) => !existsSync(path)), 5000, 'both backup versions are expired');
  } finally {
    stop.abort();
    await daemon;
  }
});

test('AUD-03 a previous-version read-only login stays read-only and its unchained event is covered by the next write', bounded, async (t) => {
  const r = await legacyRig(t, 2, true);
  using old = r.previous.connect();
  const original = old.prepare("SELECT generation FROM accounts WHERE id='gmail'").get();
  assert.ok(original);
  const services = createServices(r);
  t.after(() => services.close());
  assert.equal(services.accounts.writeSettings('gmail').policy, 'read_only');
  // Use the old connection and its legacy column list. The populated v2
  // fixture already holds a live read-only OAuth grant in the test store.
  old.exec('BEGIN IMMEDIATE');
  assert.equal(old.prepare("UPDATE accounts SET generation=? WHERE id='gmail' AND generation=?")
    .run(randomUUID(), String(original.generation)).changes, 1);
  old.prepare("INSERT INTO audit_log (at,actor,event,account_id,detail_json) VALUES (?,'cli','account.reauthorized','gmail','{}')").run(r.clock.now().getTime());
  old.exec('COMMIT');
  await services.accounts.test('gmail');
  assert.equal(services.accounts.writeSettings('gmail').policy, 'read_only');
  assert.equal(services.accounts.writeSettings('gmail').grantedPolicy, 'read_only');
  await assert.rejects(services.drafts.create({ accountId: 'gmail', kind: 'new', to: ['alice@example.test'], body: 'Probe', saveTo: 'provider' }), { code: 'write_not_allowed' });
  assert.equal(services.audit.verify().uncovered, 0);
  assert.equal(services.audit.verify().ok, true);
});
