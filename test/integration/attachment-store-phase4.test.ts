import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { eventually, tempDir } from '../support/system.ts';
import { digest, hub } from './hub-harness.ts';
import { fixtureFile, smtpHub } from './rich-harness.ts';
import { bounded, outgoing, sql } from './write-harness.ts';

test('ATT-01 FIFO selection is rejected without blocking or leaving a staged file', bounded, async (t) => {
  const r = await hub(t);
  const path = join(tempDir(t), 'attachment.pipe');
  execFileSync('/usr/bin/mkfifo', [path]);
  const draft = await r.services.drafts.create(outgoing);
  await assert.rejects(r.services.drafts.attach(draft.id, [path]), { code: 'invalid_input' });
  assert.equal(r.services.drafts.get(draft.id).revision, draft.revision);
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
});

test('ATT-01 attachment names preserve the extension and discard controls and path components', bounded, async (t) => {
  const r = await hub(t);
  const input = `safe\u202e${'z'.repeat(212)}.unknownextension`;
  const attached = await r.services.drafts.create(outgoing, [fixtureFile(t, input, 'typed bytes')]);
  const [file] = attached.attachments;
  assert.ok(file);
  assert.ok(file.filename.length <= LIMITS.attachmentNameMaxChars);
  assert.match(file.filename, /\.unknownextension$/);
  assert.doesNotMatch(file.filename, /[\/\\\u202e\r\n]/);
  assert.equal(file.mimeType, 'application/octet-stream');
});

test('ATT-04 account removal drops its unshared bytes and retains bytes owned by another account', bounded, async (t) => {
  const r = await hub(t);
  await r.services.accounts.add({ ...r.account, id: 'another', address: 'another@example.test' }, r.password);
  const shared = fixtureFile(t, 'shared.txt', 'Shared payload');
  const unique = fixtureFile(t, 'unique.txt', 'Unique payload');
  await r.services.drafts.create(outgoing, [shared, unique]);
  const retained = await r.services.drafts.create({ ...outgoing, accountId: 'another' }, [shared]);
  const store = join(r.home, 'attachments');
  await r.services.accounts.remove(r.account.id);
  assert.equal(existsSync(join(store, digest('Unique payload'))), false);
  assert.equal(existsSync(join(store, digest('Shared payload'))), true);
  assert.equal(r.services.drafts.get(retained.id).attachments[0]?.sha256, digest('Shared payload'));
  assert.deepEqual(r.rows('SELECT account_id FROM attachment_files'), [{ account_id: 'another' }]);
});

test('ATT-04 startup removes old temporary and orphan bytes after a send and retains a fresh staging file', bounded, async (t) => {
  const r = await smtpHub(t);
  const bytes = 'Payload sent before cleanup';
  const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'sent.txt', bytes)]);
  assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  assert.equal(r.smtp.deliveries.length, 1);
  r.services.drafts.discard(draft.id);
  const store = join(r.home, 'attachments');
  const old = join(store, '.tmp-80651a74-6ccd-461b-86dd-df2335195adb');
  const fresh = join(store, '.tmp-7a62bcef-becf-4c10-9b94-93ae74b6a81f');
  const orphan = join(store, digest('Crash orphan'));
  for (const [path, contents] of [[old, 'Old'], [fresh, 'Fresh'], [orphan, 'Crash orphan']] as const) writeFileSync(path, contents, { mode: 0o600 });
  utimesSync(old, new Date(+r.clock.now() - 3_600_001), new Date(+r.clock.now() - 3_600_001));
  utimesSync(fresh, r.clock.now(), r.clock.now());
  await r.engine.stop();
  const replacement = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => replacement.stop());
  await replacement.start();
  await eventually(() => [old, orphan, join(store, digest(bytes))].every((path) => !existsSync(path)), 3000, 'startup attachment collection');
  assert.equal(existsSync(fresh), true);
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
});

test('ATT-04 the 500 MiB store limit rejects a new digest while retained drafts occupy the store', bounded, async (t) => {
  const r = await hub(t);
  const store = join(r.home, 'attachments');
  mkdirSync(store, { mode: 0o700, recursive: true });
  using db = sql(r.home);
  const block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < LIMITS.attachmentStoreMaxBytes / LIMITS.attachmentsMaxBytes; i++) {
    const draft = await r.services.drafts.create(outgoing);
    const hash = createHash('sha256').update(Buffer.from([i]));
    for (let offset = 1; offset < LIMITS.attachmentsMaxBytes; offset += block.length) {
      hash.update(block.subarray(0, Math.min(block.length, LIMITS.attachmentsMaxBytes - offset)));
    }
    const sha = hash.digest('hex');
    const path = join(store, sha);
    writeFileSync(path, Buffer.from([i]), { mode: 0o600 });
    truncateSync(path, LIMITS.attachmentsMaxBytes);
    assert.equal(statSync(path).size, LIMITS.attachmentsMaxBytes);
    db.exec('BEGIN IMMEDIATE');
    const file = db.prepare('INSERT INTO attachment_files(account_id, sha256, filename, mime_type, size, origin, created_at) VALUES(?,?,?,?,?,?,?)')
      .run(r.account.id, sha, 'retained.bin', 'application/octet-stream', LIMITS.attachmentsMaxBytes, 'file', +r.clock.now()).lastInsertRowid;
    db.prepare('INSERT INTO draft_attachments(draft_id, position, file_id) VALUES(?,?,?)').run(draft.id, 0, file);
    db.prepare("UPDATE drafts SET attachments_state='ready', revision=revision+1 WHERE id=?").run(draft.id);
    db.exec('COMMIT');
  }
  const fresh = await r.services.drafts.create(outgoing);
  const file = fixtureFile(t, 'new.bin', 'A distinct digest');
  await assert.rejects(r.services.drafts.attach(fresh.id, [file]), { code: 'conflict' });
  assert.equal(r.services.drafts.get(fresh.id).revision, fresh.revision);
  assert.equal(r.rows('SELECT sum(size) AS bytes FROM attachment_files')[0]?.bytes, LIMITS.attachmentStoreMaxBytes);
  assert.equal(existsSync(join(store, digest('A distinct digest'))), false);
});

test('ATT-04 a failed collection transaction leaves durable rows and bytes for the next sweep', bounded, async (t) => {
  const r = await hub(t);
  const payload = 'Unreferenced after discard';
  const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'unreferenced.txt', payload)]);
  r.services.drafts.discard(draft.id);
  const sha = digest(payload);
  const path = join(r.home, 'attachments', sha);
  await r.engine.stop();
  using db = sql(r.home);
  db.exec(`CREATE TRIGGER test_rollback_attachment_collection BEFORE DELETE ON attachment_files WHEN OLD.sha256='${sha}'
    BEGIN SELECT RAISE(ABORT, 'injected collection rollback'); END`);
  try {
    const runner = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
    // Mail goes on although the clean-up fails.
    try { assert.equal((await runner.runOnce({ force: true })).accounts[0]?.ok, true); } finally { await runner.stop(); }
    assert.equal(existsSync(path), true);
    assert.equal(r.rows('SELECT id FROM attachment_files WHERE sha256=?', sha).length, 1);
  } finally {
    db.exec('DROP TRIGGER test_rollback_attachment_collection');
  }
  const retry = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => retry.stop());
  await retry.start();
  await eventually(() => !existsSync(path), 4000, 'retry attachment collection');
  assert.deepEqual(r.rows('SELECT id FROM attachment_files WHERE sha256=?', sha), []);
});
