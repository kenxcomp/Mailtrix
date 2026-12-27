import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from './hub-harness.ts';
import { smtpHub } from './rich-harness.ts';
import { bounded, outgoing } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

test('ATT-03 a transient original fetch backs off three times and can be retried by the user', bounded, async (t) => {
  const r = await smtpHub(t);
  const source = await r.receive({ attachments: [{ name: 'wanted.txt', content: 'expected payload' }] });
  const api = await writeMcp(t, r.home);
  const created = await api.call('create_draft', {
    account_id: r.account.id, kind: 'forward', message_id: source.id, to: outgoing.to, attach_original: 'all', save_to: 'provider',
  });
  let failures = 0;
  r.server.fault = ({ name, args }) => {
    if (name !== 'UID FETCH' || !/BODY\.PEEK/i.test(args)) return undefined;
    failures++;
    return { kind: 'drop' };
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await r.run();
    const [state] = r.rows('SELECT attachments_attempts, attachments_not_before FROM drafts WHERE id=?', created.id);
    assert.equal(state?.attachments_attempts, attempt);
    assert.equal(r.server.mailbox(r.folders.drafts).messages.length, 0);
    assert.equal(r.services.drafts.get(created.id).attachmentsState, attempt === 3 ? 'failed' : 'wanted');
    if (attempt !== 3) {
      const before = failures;
      assert.ok(Number(state?.attachments_not_before) > +r.clock.now());
      await r.run();
      assert.equal(failures, before);
      await r.clock.jump(Number(state?.attachments_not_before) - +r.clock.now() + 1);
    }
  }
  assert.ok(r.services.drafts.get(created.id).attachmentsError);
  assert.equal((await api.raw('send_draft', { draft_id: created.id })).isError, true);
  r.server.fault = () => undefined;
  const recovered = await r.services.drafts.attachOriginal(created.id);
  assert.equal(recovered.attachmentsState, 'ready');
  assert.deepEqual(recovered.attachments.map(({ sha256 }) => sha256), [digest('expected payload')]);
  await r.run();
  assert.equal(r.server.mailbox(r.folders.drafts).messages.length, 1);
});
