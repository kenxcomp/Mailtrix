import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { FakeGmail } from '../support/fake-gmail.ts';
import { digest } from './hub-harness.ts';
import { fixtureFile, vendorMail } from './rich-harness.ts';
import { bounded, code } from './write-harness.ts';

for (const mode of ['inline', 'upload', 'refused', 'lost answer'] as const) {
  test(`WGMAIL-02 ${mode} preserves the thread and distinguishes refusal from unclear outcome`, bounded, async (t) => {
    const r = await vendorMail(t, 'gmail');
    assert.ok(r.api instanceof FakeGmail && 'threadId' in r.first);
    const api = r.api;
    const isUpload = (url: URL) => url.searchParams.get('uploadType') === 'multipart';
    if (mode === 'refused') api.host.intercept = ({ url }) => isUpload(url) ? { status: 413 } : undefined;
    if (mode === 'lost answer') api.host.after = ({ url }) => isUpload(url) ? 'drop' : undefined;
    const bytes = Buffer.alloc((mode === 'inline' ? 2 : 4) * 1024 * 1024, 0x61);
    const draft = await r.services.drafts.create({ accountId: 'gmail', kind: 'reply', messageId: r.id, body: 'Reply' }, [fixtureFile(t, 'data.bin', bytes)]);
    const result = await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code);
    if (mode === 'refused') {
      assert.deepEqual([result.state, result.outcome, api.sent.length], ['failed', 'failed:message_too_large', 0]);
      assert.equal(api.host.count(({ url }) => isUpload(url)), 1);
    } else {
      assert.equal(result.state, mode === 'lost answer' ? 'unknown' : 'done');
      assert.deepEqual(api.ways, [mode === 'inline' ? 'inline' : 'upload']);
      assert.deepEqual(api.sent.map(({ threadId }) => threadId), [r.first.threadId]);
      assert.equal(digest((await simpleParser(api.sent[0]!.raw)).attachments[0]!.content), digest(bytes));
    }
  });
}

for (const [size, way] of [[3_050_000, 'inline'], [3_080_000, 'upload']] as const) {
  test(`WGMAIL-02 provider drafts near the MIME limit use ${way} and preserve the thread and exact attachment`, bounded, async (t) => {
    const r = await vendorMail(t, 'gmail');
    assert.ok(r.api instanceof FakeGmail && 'threadId' in r.first);
    const bytes = Buffer.alloc(size, 0xa3);
    const draft = await r.services.drafts.create({
      accountId: 'gmail', kind: 'reply', messageId: r.id, body: 'The reply.', saveTo: 'provider',
    }, [fixtureFile(t, 'binary.bin', bytes)]);
    await r.engine.runOnce({ force: true });
    assert.equal(r.services.drafts.get(draft.id).saveState, 'done');
    assert.deepEqual(r.api.ways, [way]);
    assert.deepEqual(r.api.drafts.map(({ threadId }) => threadId), [r.first.threadId]);
    const [saved] = r.api.drafts;
    assert.ok(saved);
    assert.ok(Math.abs(saved.raw.length - 4 * 1024 * 1024) < 32_000);
    assert.equal(saved.raw.length <= 4 * 1024 * 1024, way === 'inline');
    assert.equal(digest((await simpleParser(saved.raw)).attachments[0]!.content), digest(bytes));
    assert.deepEqual(r.api.sent, []);
  });
}
