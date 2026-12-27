import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { digest, hub } from './hub-harness.ts';
import { fixtureFile, smtpHub } from './rich-harness.ts';
import { bounded, outgoing } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

test('ATT-01 copies local bytes into a private digest store and revisions track attachment changes', bounded, async (t) => {
  const r = await hub(t);
  const file = fixtureFile(t, 'résumé.txt', 'original bytes');
  const link = join(file, '..', 'symlink.txt');
  symlinkSync(file, link);
  const draft = await r.services.drafts.create(outgoing);
  const attached = await r.services.drafts.attach(draft.id, [link]);
  const hash = digest('original bytes');
  assert.equal(attached.revision, draft.revision + 1);
  assert.equal(attached.attachmentsState, 'ready');
  assert.deepEqual(attached.attachments.map(({ origin, sha256, size, mimeType }) => [origin, sha256, size, mimeType]), [['file', hash, 14, 'text/plain']]);
  const stored = join(r.home, 'attachments', hash);
  writeFileSync(file, 'changed original');
  assert.equal(readFileSync(stored, 'utf8'), 'original bytes');
  assert.equal(statSync(stored).mode & 0o777, 0o600);
  assert.equal(statSync(join(r.home, 'attachments')).mode & 0o777, 0o700);
  const inside = join(r.home, 'private.txt');
  writeFileSync(inside, 'private');
  mkdirSync(join(r.home, 'directory'));
  for (const bad of [inside, join(r.home, 'directory')]) await assert.rejects(r.services.drafts.attach(draft.id, [bad]), { code: 'invalid_input' });
  await assert.rejects(r.services.drafts.attach(draft.id, Array.from({ length: 26 }, (_, i) => fixtureFile(t, `part-${i}.txt`, String(i)))), { code: 'invalid_input' });
  const large = fixtureFile(t, 'large.bin', Buffer.alloc(LIMITS.attachmentsMaxBytes + 1));
  await assert.rejects(r.services.drafts.attach(draft.id, [large]), { code: 'message_too_large' });
  assert.equal(r.services.drafts.get(draft.id).revision, attached.revision);
  assert.deepEqual(r.services.drafts.detach(draft.id, 1).attachments, []);
});

test('ATT-03 MCP queues originals for the daemon, which saves only after fetching them', bounded, async (t) => {
  const r = await smtpHub(t);
  const original = await r.receive({ attachments: [{ name: 'same.txt', content: 'one' }, { name: 'same.txt', content: 'two' }] });
  const mcp = await writeMcp(t, r.home);
  const input = { account_id: r.account.id, kind: 'forward', message_id: original.id, to: outgoing.to, body: 'Forwarded' } as const;
  const draft = await mcp.call('create_draft', { ...input, attach_original: 'all', save_to: 'provider' });
  assert.equal(draft.attachments_state, 'wanted');
  assert.equal((await mcp.raw('send_draft', { draft_id: draft.id })).isError, true);
  assert.throws(() => r.services.drafts.save(draft.id), { code: 'conflict' });
  assert.equal(r.server.mailbox(r.folders.drafts).messages.length, 0);
  await r.run();
  const ready = r.services.drafts.get(draft.id);
  assert.equal(ready.attachmentsState, 'ready');
  assert.ok(ready.revision > draft.revision);
  assert.deepEqual(ready.attachments.map(({ sha256 }) => sha256), [digest('one'), digest('two')]);
  assert.equal(new Set(ready.attachments.map(({ filename }) => filename)).size, 2);
  assert.equal(r.server.mailbox(r.folders.drafts).messages.length, 1);
  assert.ok((await mcp.call('send_draft', { draft_id: draft.id })).approval_id);
  const detached = r.services.drafts.detach(draft.id, 2);
  assert.equal(detached.revision, ready.revision + 1);
  assert.deepEqual(detached.attachments.map(({ sha256 }) => sha256), [digest('one')]);
  assert.ok(detached.warnings.some(({ code }) => code === 'attachments_omitted'));
  assert.equal((await mcp.raw('create_draft', { ...input, files: ['/never/read'] })).isError, true);
});

test('ATT-04 the collector keeps bytes held by a pending approval after its draft is discarded', bounded, async (t) => {
  const r = await smtpHub(t);
  const payload = 'request holds these bytes';
  const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'held.txt', payload)]);
  const { approvalId } = r.services.drafts.send(draft.id);
  r.services.drafts.discard(draft.id);
  const stored = join(r.home, 'attachments', digest(payload));
  await r.engine.stop();
  const { createEngine } = await import('../../src/app/engine.ts');
  const restarted = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => restarted.stop());
  await restarted.runOnce({ force: true });
  assert.ok(existsSync(stored));
  await r.clock.jump(24 * 3600_000 + 1000);
  await restarted.start();
  const { eventually } = await import('../support/system.ts');
  await eventually(() => !existsSync(stored), 5000, 'expired attachment removal');
  assert.notEqual(r.services.approvals.show(approvalId).state, 'pending');
});

test('ATT-05 dangerous, disguised and macro names appear in approvals and tool receipts', bounded, async (t) => {
  const r = await smtpHub(t);
  const names = ['launch.exe', 'receipt.pdf.exe', 'budget.docm'];
  const original = await r.receive({ attachments: names.map((name, index) => ({ name, ...(index === 1 ? { type: 'application/pdf' } : {}) })) });
  const draft = await r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: original.id, attachOriginal: 'all' });
  const api = await writeMcp(t, r.home);
  const receipt = await api.call('send_draft', { draft_id: draft.id });
  const preview = r.services.approvals.show(receipt.approval_id);
  for (const [index, code] of ['attachment_dangerous', 'attachment_disguised', 'attachment_macro'].entries()) {
    assert.ok(preview.warnings.some((warning) => warning.code === code && JSON.stringify(warning.values).includes(names[index]!)), code);
    assert.ok(receipt.warnings.some((warning) => warning.code === code), code);
    assert.ok(preview.text.includes(names[index]!));
  }
});

for (const checkpoint of ['attachments.fetched', 'attachments.stored'] as const) {
  test(`ATT-04 interruption at ${checkpoint} cannot leave a committed row without its bytes`, bounded, async (t) => {
    const crash = new Error('attachment staging interrupted');
    let armed = false;
    const r = await hub(t, { services: { checkpoint(name) { if (armed && name === checkpoint) throw crash; } } });
    const payload = 'durable payload';
    const source = await r.receive({ attachments: [{ name: 'durable.txt', content: payload }] });
    const draft = await r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: source.id });
    armed = true;
    await assert.rejects(r.services.drafts.attachOriginal(draft.id, 'all'), (error) => error === crash);
    armed = false;
    const committed = r.rows('SELECT sha256 FROM attachment_files');
    const stored = join(r.home, 'attachments', digest(payload));
    if (checkpoint === 'attachments.fetched') assert.deepEqual(committed, []);
    else assert.deepEqual(committed, [{ sha256: digest(payload) }]);
    if (committed.length) assert.equal(readFileSync(stored, 'utf8'), payload);
    const retried = await r.services.drafts.attachOriginal(draft.id, 'all');
    assert.deepEqual(retried.attachments.map(({ sha256 }) => sha256), [digest(payload)]);
    assert.equal(readFileSync(stored, 'utf8'), payload);
    assert.equal(r.rows('SELECT id FROM attachment_files').length, 1);
  });
}
