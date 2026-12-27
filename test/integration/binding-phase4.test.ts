import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { digest } from './hub-harness.ts';
import { assertRich, fixtureFile, smtpHub } from './rich-harness.ts';
import { bounded, outgoing } from './write-harness.ts';

for (const point of ['before code', 'during code', 'after decision'] as const) {
  test(`BIND-01 changed stored bytes ${point} cannot reach SMTP`, bounded, async (t) => {
    const payload = 'bound bytes';
    let change = () => {};
    const r = await smtpHub(t, { services: { checkpoint(name) {
      if (point === 'after decision' && name === 'approval.decided') change();
    } } });
    const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'bound.txt', payload)]);
    const { approvalId } = r.services.drafts.send(draft.id);
    change = () => writeFileSync(join(r.home, 'attachments', digest(payload)), 'other bytes');
    if (point === 'before code') {
      change();
      await assert.rejects(r.services.approvals.approve(approvalId, async () => assert.fail('must refuse before prompting')), { code: 'approval_invalid', refusal: 'attachment' });
    } else {
      try {
        const result = await r.services.approvals.approve(approvalId, async ({ payloadSha256 }) => {
          if (point === 'during code') change();
          return payloadSha256.slice(0, 6);
        });
        assert.deepEqual([result.state, result.outcome], ['failed', 'failed:attachment_unavailable']);
      } catch (error) {
        assert.equal(point, 'during code');
        assert.match(String((error as { code?: string }).code), /^approval_invalid$/);
        assert.equal((error as { refusal?: string }).refusal, 'attachment');
      }
    }
    assert.equal(r.smtp.count('MAIL'), 0);
    assert.deepEqual(r.smtp.deliveries, []);
  });
}

test('BIND-02 preview contains the format, whole digests, types and sizes and distinct contents have distinct hashes', bounded, async (t) => {
  const r = await smtpHub(t);
  const payload = 'small payload';
  const file = fixtureFile(t, 'preview.txt', payload);
  const first = await r.services.drafts.create({ ...outgoing, body: '**Approved**', bodyFormat: 'markdown' }, [file]);
  const a = r.services.approvals.show(r.services.drafts.send(first.id).approvalId);
  assert.ok(a.html);
  const blocks = a.text.split('=== CHECK BEFORE YOU APPROVE ===');
  assert.equal(blocks.length, 2);
  for (const block of blocks) {
    assert.match(block, /^Format: .*markdown/im);
    for (const value of ['preview.txt', 'text/plain', String(Buffer.byteLength(payload)), digest(payload),
      String(Buffer.byteLength(a.html)), digest(a.html)]) assert.ok(block.includes(value), value);
  }
  const second = await r.services.drafts.create({ ...outgoing, body: '**Approved**', bodyFormat: 'plain' }, [file]);
  const b = r.services.approvals.show(r.services.drafts.send(second.id).approvalId);
  assert.equal(b.html, null);
  assert.notEqual(a.payloadSha256, b.payloadSha256);
});

test('BIND-03 SMTP and its Sent APPEND receive identical bytes for every part combination', bounded, async (t) => {
  const r = await smtpHub(t);
  const bytes = Buffer.from([0, 1, 2, 254, 255]);
  const file = fixtureFile(t, 'binary.bin', bytes);
  for (const format of ['plain', 'markdown'] as const) {
    for (const attach of [false, true]) {
      const draft = await r.services.drafts.create({ ...outgoing, bodyFormat: format, body: '**Approved**' }, attach ? [file] : []);
      assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
      const received = r.smtp.deliveries.at(-1)!.data;
      const copy = r.server.mailbox(r.folders.sent).messages.at(-1)!.source;
      assert.deepEqual(received, copy);
      const parsed = await simpleParser(received);
      assert.equal(parsed.attachments.length, Number(attach));
      if (attach) assert.deepEqual(parsed.attachments[0]!.content, bytes);
      if (format === 'markdown') await assertRich(received, attach ? [['binary.bin', bytes]] : []);
      else assert.equal(parsed.html, false);
      const raw = received.toString('utf8');
      assert.equal(/multipart\/mixed/i.test(raw), attach);
      assert.equal(/multipart\/alternative/i.test(raw), format === 'markdown');
    }
  }
});

test('BIND-01 a correctly hashed SQL request with divergent plain and rich content is refused', bounded, async (t) => {
  const { randomUUID } = await import('node:crypto');
  const { payloadHash } = await import('../../src/approval/hash.ts');
  const { sql } = await import('./write-harness.ts');
  const r = await smtpHub(t);
  const draft = await r.services.drafts.create({ ...outgoing, bodyFormat: 'markdown', body: '**The approved text**' });
  const genuine = r.services.drafts.send(draft.id);
  using db = sql(r.home);
  const original = db.prepare('SELECT * FROM approval_requests WHERE id=?').get(genuine.approvalId);
  assert.ok(original);
  const content = JSON.parse(String(original.content_json));
  assert.ok(content.html);
  const forged = {
    id: randomUUID(), account_id: r.account.id, action: 'send', actor: 'cli', target_message_id: null, target_key: null,
    recipients_json: String(original.recipients_json), subject: String(original.subject),
    content_json: JSON.stringify({ ...content, text: 'Different instructions for the approver' }),
    created_at: Number(original.created_at), expires_at: Number(original.expires_at),
  };
  db.prepare(`INSERT INTO approval_requests (id,account_id,action,actor,target_message_id,target_key,recipients_json,subject,content_json,created_at,expires_at,payload_sha256)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(forged.id, forged.account_id, forged.action, forged.actor, null, null, forged.recipients_json, forged.subject,
      forged.content_json, forged.created_at, forged.expires_at, payloadHash(forged));
  await assert.rejects(r.services.approvals.approve(forged.id, async () => assert.fail('the forged request must never prompt')), { code: 'approval_invalid', refusal: 'altered' });
  assert.equal(r.smtp.count('MAIL'), 0);
  assert.deepEqual(r.smtp.deliveries, []);
});

const boundFields = ['format', 'html', 'name', 'type', 'size', 'digest', 'order', 'count'] as const;
for (const field of boundFields) {
  for (const point of ['before preview', 'after preview', 'after decision'] as const) {
    test(`BIND-01 changing ${field} ${point} cannot send any SMTP bytes`, bounded, async (t) => {
      const { sql } = await import('./write-harness.ts');
      const { messageContentSchema } = await import('../../src/domain/contracts/write-schemas.ts');
      let tamper = () => {};
      const r = await smtpHub(t, { services: { checkpoint(name) {
        if (point === 'after decision' && name === 'approval.decided') tamper();
      } } });
      const draft = await r.services.drafts.create({ ...outgoing, bodyFormat: 'markdown', body: '**Approved book**' }, [
        fixtureFile(t, 'book.txt', 'book'), fixtureFile(t, 'invoice.pdf', 'invoice'),
      ]);
      const { approvalId } = r.services.drafts.send(draft.id);
      tamper = () => {
        using db = sql(r.home);
        const row = db.prepare('SELECT content_json FROM approval_requests WHERE id=?').get(approvalId);
        const item = messageContentSchema.parse(JSON.parse(String(row?.content_json)));
        assert.equal(item.attachments?.length, 2);
        const files = item.attachments!;
        const file = files[0]!;
        if (field === 'format') item.body_format = 'plain';
        if (field === 'html') item.html = item.html!.replace('Approved book', 'Changed book');
        if (field === 'name') file.filename = 'different.txt';
        if (field === 'type') file.mime_type = 'application/pdf';
        if (field === 'size') file.size++;
        if (field === 'digest') file.sha256 = digest('a different payload');
        if (field === 'order') files.reverse();
        if (field === 'count') files.pop();
        const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='approval_requests_no_update'").get();
        assert.equal(typeof trigger?.sql, 'string');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec('DROP TRIGGER approval_requests_no_update');
          db.prepare('UPDATE approval_requests SET content_json=? WHERE id=?').run(JSON.stringify(item), approvalId);
          db.exec(String(trigger?.sql));
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      };
      if (point === 'before preview') tamper();
      let refused = false;
      try {
        const result = await r.services.approvals.approve(approvalId, async ({ payloadSha256 }) => {
          assert.notEqual(point, 'before preview', 'corruption must be found before prompting');
          if (point === 'after preview') tamper();
          return payloadSha256.slice(0, 6);
        });
        assert.equal(result.state, 'failed');
        refused = true;
      } catch (error) {
        if ((error as { code?: string }).code !== 'approval_invalid') throw error;
        refused = true;
      }
      assert.equal(refused, true);
      assert.equal(r.smtp.count('MAIL'), 0);
      assert.deepEqual(r.smtp.deliveries, []);
    });
  }
}

for (const mismatch of ['other account', 'other name'] as const) {
  test(`BIND-01 a correctly hashed attachment naming an ${mismatch} is rejected by storage`, bounded, async (t) => {
    const { randomUUID } = await import('node:crypto');
    const { payloadHash } = await import('../../src/approval/hash.ts');
    const { messageContentSchema } = await import('../../src/domain/contracts/write-schemas.ts');
    const { sql } = await import('./write-harness.ts');
    const r = await smtpHub(t);
    await r.services.accounts.add({ ...r.account, id: 'foreign', address: 'foreign@example.test' }, r.password);
    const local = await r.services.drafts.create(outgoing, [fixtureFile(t, 'owned.txt', 'Owned bytes')]);
    const other = await r.services.drafts.create({ ...outgoing, accountId: 'foreign' }, [fixtureFile(t, 'foreign.txt', 'Foreign bytes')]);
    const proposed = r.services.drafts.send(local.id);
    using db = sql(r.home);
    const row = db.prepare('SELECT subject, content_json, recipients_json FROM approval_requests WHERE id=?').get(proposed.approvalId)!;
    const valid = messageContentSchema.parse(JSON.parse(String(row.content_json)));
    const [file] = valid.attachments!;
    assert.ok(file);
    const attachment = mismatch === 'other account'
      ? { ...file, filename: other.attachments[0]!.filename, size: other.attachments[0]!.size, sha256: other.attachments[0]!.sha256 }
      : { ...file, filename: 'another.txt' };
    const request = {
      id: randomUUID(), action: 'send', account_id: r.account.id, actor: 'cli',
      target_message_id: null, target_key: null, recipients_json: String(row.recipients_json), subject: String(row.subject),
      content_json: JSON.stringify({ ...valid, attachments: [attachment] }), created_at: +r.clock.now(), expires_at: +r.clock.now() + 60_000,
    };
    assert.throws(() => db.prepare(`INSERT INTO approval_requests (id,account_id,action,actor,target_message_id,target_key,recipients_json,subject,content_json,created_at,expires_at,payload_sha256)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(request.id, request.account_id, request.action, request.actor, null, null, request.recipients_json,
      request.subject, request.content_json, request.created_at, request.expires_at, payloadHash(request)), /no such file in this account/);
    assert.equal(r.smtp.count('MAIL'), 0);
    assert.deepEqual(r.smtp.deliveries, []);
  });
}
