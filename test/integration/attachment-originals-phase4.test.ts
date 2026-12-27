import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, hub } from './hub-harness.ts';
import { vendorMail } from './rich-harness.ts';
import { bounded, outgoing } from './write-harness.ts';

for (const provider of ['imap', 'gmail', 'outlook'] as const) {
  test(`ATT-02 ${provider} fetches exact original bytes by 1-based selection and all`, bounded, async (t) => {
    const second = Buffer.alloc(5 * 1024 * 1024 + 100, 0xab);
    const attachments = [{ name: 'small.txt', type: 'text/plain', content: 'first' }, { name: 'large.bin', content: second }];
    const local = provider === 'imap' ? await hub(t) : null;
    const vendor = provider === 'imap' ? null : await vendorMail(t, provider, attachments);
    const source = local ? await local.receive({ attachments }) : { id: vendor!.id };
    const services = (local ?? vendor!).services;
    const create = (attachOriginal: 'all' | number[]) => services.drafts.create({
      kind: 'forward', accountId: local ? 'primary' : provider, messageId: source.id,
      to: outgoing.to, attachOriginal,
    });
    const selected = await create([2]);
    assert.deepEqual(selected.attachments.map(({ filename, sha256, size, origin }) => [filename, sha256, size, origin]),
      [['large.bin', digest(second), second.length, 'original']]);
    const all = await create('all');
    assert.deepEqual(all.attachments.map(({ sha256 }) => sha256), [digest('first'), digest(second)]);
    if (local) assert.ok(local.server.commands.filter(({ name, args }) => name === 'UID FETCH' && /<4194304\./.test(args)).length > 0);
  });
}

test('ATT-02 a cut IMAP original whose fetched prefix changes cannot attach mismatched bytes', bounded, async (t) => {
  const r = await hub(t);
  const bytes = Buffer.alloc(5 * 1024 * 1024, 0x66);
  const { id, remote } = await r.receive({ attachments: [{ name: 'large.bin', content: bytes }] });
  const row = r.rows('SELECT content_key FROM messages WHERE id=?', Number(id))[0];
  assert.match(String(row?.content_key), /^cut:/);
  const marker = Buffer.from('Received:');
  const offset = remote.source.indexOf(marker);
  assert.ok(offset >= 0);
  remote.source[offset + marker.length + 1] = 0x58;
  await assert.rejects(r.services.drafts.create({ accountId: 'primary', kind: 'forward', messageId: id, to: outgoing.to, attachOriginal: 'all' }), { code: 'conflict' });
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
});

for (const change of ['size', 'time', 'moved', 'incomplete read', 'interrupted fetch'] as const) {
  test(`ATT-02 an IMAP original with ${change} cannot stage unverified attachments`, bounded, async (t) => {
    const r = await hub(t);
    const { id, remote } = await r.receive({ attachments: [{ name: 'large.bin', content: Buffer.alloc(5 * 1024 * 1024, 0x33) }] });
    assert.match(String(r.rows('SELECT content_key FROM messages WHERE id=?', Number(id))[0]?.content_key), /^cut:/);
    if (change === 'size') remote.source = Buffer.concat([remote.source, Buffer.from('changed length')]);
    if (change === 'time') remote.internalDate = new Date(+remote.internalDate + 60_000);
    if (change === 'moved') r.server.inbox.moveTo(remote.uid, r.server.mailbox(r.folders.archive));
    r.server.fault = ({ name, args }) => {
      if (name !== 'UID FETCH' || !/<4194304\./.test(args)) return undefined;
      if (change === 'incomplete read') return { kind: 'cut', bytes: 1024 };
      if (change === 'interrupted fetch') return { kind: 'drop' };
    };
    await assert.rejects(r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: id, attachOriginal: 'all' }),
      (error: unknown) => {
        const code = (error as { code?: string }).code;
        return change === 'incomplete read' || change === 'interrupted fetch'
          ? ['conflict', 'network_error', 'timeout', 'attachment_unavailable'].includes(String(code))
          : code === 'conflict';
      });
    assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
    assert.deepEqual(r.rows('SELECT draft_id FROM draft_attachments'), []);
  });
}

test('ATT-02 an original above the 36 MiB source limit never stages attachment bytes', bounded, async (t) => {
  const { LIMITS } = await import('../../src/domain/contracts/limits.ts');
  const r = await hub(t);
  const at = r.clock.now();
  const { id, remote } = await r.receive({ attachments: [{ name: 'huge.bin', content: Buffer.alloc(28 * 1024 * 1024, 0xf2) }] });
  assert.ok(remote.source.length > LIMITS.originalMaxBytes);
  assert.ok(+remote.internalDate >= +at);
  await assert.rejects(r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: id, attachOriginal: 'all' }),
    (error: unknown) => ['message_too_large', 'attachment_unavailable'].includes(String((error as { code?: string }).code)));
  assert.deepEqual(r.rows('SELECT id FROM attachment_files'), []);
});
