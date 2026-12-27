import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { payloadHash } from '../../src/approval/hash.ts';
import { messageContentSchema } from '../../src/domain/contracts/write-schemas.ts';
import { FakeZone } from '../support/fakes.ts';
import { digest } from './hub-harness.ts';
import { fixtureFile, smtpHub } from './rich-harness.ts';
import { vendorRig } from './vendor-harness.ts';
import { bounded, code, outgoing, sql } from './write-harness.ts';

for (const [format, attach] of [['plain', false], ['plain', true], ['markdown', false], ['markdown', true]] as const) {
  test(`BIND-03 ${format} ${attach ? 'with' : 'without'} attachments has one reproducible MIME through SMTP, Gmail and Graph`, bounded, async (t) => {
    const address = 'author@example.test';
    const smtp = await smtpHub(t, { address });
    const vendor = vendorRig(t, { zone: new FakeZone('UTC').read });
    const gmail = await vendor.gmail(address);
    const graph = await vendor.graph(address);
    for (const item of [gmail, graph]) {
      await vendor.add(item.oauth, address);
      await vendor.login(item.oauth, (login) => vendor.services.accounts.setWritePolicy(item.oauth.provider, 'gated_send', { login, confirm: async () => item.oauth.provider }));
    }
    const bytes = Buffer.from([0, 0xff, 0xba, 0x01]);
    const files = attach ? [fixtureFile(t, 'fixed.bin', bytes)] : [];
    const timestamp = +smtp.clock.now();
    for (const [account, rig] of [['primary', smtp], ['gmail', vendor], ['outlook', vendor]] as const) {
      for (let repetition = 0; repetition < 2; repetition++) {
        const draft = await rig.services.drafts.create({ ...outgoing, accountId: account, bodyFormat: format, body: '**Approved**' }, files);
        const { approvalId } = rig.services.drafts.send(draft.id);
        using db = sql(rig.home);
        const row = db.prepare('SELECT content_json,recipients_json,subject FROM approval_requests WHERE id=?').get(approvalId)!;
        const content = messageContentSchema.parse(JSON.parse(String(row.content_json)));
        assert.equal(content.body_format, format);
        assert.equal(content.attachments?.length, files.length);
        const frozen = {
          id: randomUUID(), account_id: account, action: 'send', actor: 'cli', target_message_id: null, target_key: null,
          recipients_json: String(row.recipients_json), subject: String(row.subject),
          content_json: JSON.stringify({ ...content, message_id: '<fixed-wire@example.test>', date: timestamp }),
          created_at: timestamp, expires_at: timestamp + 60_000,
        };
        db.prepare(`INSERT INTO approval_requests(id,account_id,action,actor,target_message_id,target_key,recipients_json,subject,content_json,created_at,expires_at,payload_sha256)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(frozen.id, account, 'send', 'cli', null, null, frozen.recipients_json, frozen.subject,
          frozen.content_json, frozen.created_at, frozen.expires_at, payloadHash(frozen));
        assert.equal((await rig.services.approvals.approve(frozen.id, code)).state, 'done');
      }
    }
    const delivered = [
      ...smtp.smtp.deliveries.map(({ data }) => data),
      ...gmail.api.sent.map(({ raw }) => raw),
      ...graph.api.sent.map(({ raw }) => raw),
    ];
    assert.equal(delivered.length, 6);
    assert.equal(new Set(delivered.map(digest)).size, 1);
    const parsed = await simpleParser(delivered[0]!);
    assert.match(parsed.text ?? '', /Approved/);
    if (format === 'markdown') assert.match(String(parsed.html), /<strong>Approved<\/strong>/);
    else assert.equal(parsed.html, false);
    assert.deepEqual(parsed.attachments.map(({ content }) => content), attach ? [bytes] : []);
  });
}
