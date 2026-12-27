import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { eventually } from '../support/system.ts';
import { digest } from './hub-harness.ts';
import { fixtureFile, smtpHub } from './rich-harness.ts';
import { bounded, outgoing } from './write-harness.ts';

test('ATT-04 collection while a send is claimed preserves its bytes even after the draft is discarded', bounded, async (t) => {
  const paused = Promise.withResolvers<void>();
  let entered = false;
  let armed = false;
  const r = await smtpHub(t, { services: { async checkpoint(name) {
    if (!armed || name !== 'operation.before_dispatch') return;
    entered = true;
    await paused.promise;
  } } });
  await r.services.accounts.add({ ...r.account, id: 'unrelated', address: 'unrelated@example.test' }, r.password);
  const payload = 'Bytes held by the operation';
  const disk = join(r.home, 'attachments', digest(payload));
  const draft = await r.services.drafts.create(outgoing, [fixtureFile(t, 'hold.txt', payload)]);
  const send = r.services.drafts.send(draft.id);
  armed = true;
  const pending = r.approve(send.approvalId);
  try {
    await eventually(() => entered, 4000, 'send checkpoint');
    r.services.drafts.discard(draft.id);
    await r.services.accounts.remove('unrelated');
    assert.equal(readFileSync(disk, 'utf8'), payload);
    assert.ok(r.rows('SELECT id FROM attachment_files WHERE sha256=?', digest(payload)).length);
    assert.deepEqual(r.smtp.deliveries, []);
  } finally {
    paused.resolve();
    await pending;
  }
  assert.ok(existsSync(disk) || r.rows('SELECT id FROM attachment_files WHERE sha256=?', digest(payload)).length === 0);
});

test('ATT-04 concurrent collection cannot orphan an original being staged for a different account', bounded, async (t) => {
  const paused = Promise.withResolvers<void>();
  let entered = false;
  let armed = false;
  const r = await smtpHub(t, { services: { async checkpoint(name) {
    if (!armed || name !== 'attachments.fetched') return;
    entered = true;
    await paused.promise;
  } } });
  await r.services.accounts.add({ ...r.account, id: 'unrelated', address: 'unrelated@example.test' }, r.password);
  const body = 'File staged during collection';
  const source = await r.receive({ attachments: [{ name: 'staged.txt', content: body }] });
  const draft = await r.services.drafts.create({ ...outgoing, kind: 'forward', messageId: source.id });
  armed = true;
  const staging = r.services.drafts.attachOriginal(draft.id, 'all');
  // The baseline rejects before the checkpoint. Observe that error alongside the checkpoint.
  const failed = staging.then(() => new Promise<never>(() => {}));
  try {
    await Promise.race([eventually(() => entered, 4000, 'original staged'), failed]);
    await r.services.accounts.remove('unrelated');
  } finally {
    paused.resolve();
    await staging;
  }
  assert.equal(r.services.drafts.get(draft.id).attachments[0]?.sha256, digest(body));
  assert.equal(readFileSync(join(r.home, 'attachments', digest(body)), 'utf8'), body);
});
