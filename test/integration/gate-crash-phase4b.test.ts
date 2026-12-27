import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';

test('GATE-04 a failed middle part never leaves a usable code', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await r.ready();
  await r.command('/new multipart@example.test');
  await r.command('/subject Multipart fixture');
  const draft = r.services.drafts.list('primary')[0]!;
  r.services.drafts.update(draft.id, 'Long multipart body fixture. '.repeat(370));
  const start = r.tg.sent.length;
  let parts = 0;
  let refused = false;
  r.telegram.host.intercept = ({ url, body }) => {
    if (!url.pathname.endsWith('/sendMessage')) return;
    parts += 1;
    if (parts === 2) {
      assert.ok(!CODE_LINE.test(String(JSON.parse(body).text)), 'the second part must precede the code');
      refused = true;
      return { status: 400, json: { ok: false, error_code: 400, description: 'Fixture multipart refusal' } };
    }
  };
  r.say('/send');
  const ended = await until('failed preview discarded', () => r.rows("SELECT sha256 FROM chat_confirmations WHERE reason='not_shown'")[0], r.tick);
  assert.ok(refused);
  assert.ok(r.tg.texts().slice(start).every((text) => !CODE_LINE.test(text)));
  await r.command(`/confirm ${String(ended.sha256).slice(0, 6)}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.equal(r.audit('confirmation.refused').at(-1)?.outcome, 'nothing_waiting');
  assert.equal(smtp.deliveries.length, 0);
});

test('GATE-05 after a crash in a batch the completed member is never repeated and the rest are interrupted', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Batch crash one' });
  await r.receive({ subject: 'Batch crash two' });
  await r.add();
  r.chats.enable(botId);
  let crashed = false;
  const engine = await r.start({ checkpoint(name) {
    if (name === 'chat.request_done' && !crashed) {
      crashed = true;
      throw new Error('fixture crash after the first batch operation');
    }
  } });
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const { code } = await r.propose('/archive m1 m2');
  const sequence = r.tg.nextUpdate;
  const repeated = r.tg.say(`/confirm ${code}`);
  await until('first batch member reached the crash checkpoint', () => crashed, r.tick);
  await engine.stop();
  r.tg.updates.push({ update_id: sequence, at: r.clock.now().getTime(), message: repeated });
  r.tg.release();
  await r.start();
  await until('interrupted batch reported', () => r.texts().some((text) => text.includes(CHAT_TEXT.ended.interrupted)), r.tick);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
  assert.equal(r.rows('SELECT id FROM operations').length, 1);
  assert.equal(r.audit('confirmation.accepted').length, 1);
  assert.equal(r.rows("SELECT request_id FROM approval_decisions WHERE decision='rejected'").length, 1);
});

test('GATE-05 replay after the decision for a local change cannot create a duplicate edit', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  let crashed = false;
  const engine = await r.start({ checkpoint(name) {
    if (name === 'chat.decided' && !crashed) {
      crashed = true;
      throw new Error('fixture crash after the local decision');
    }
  } });
  const source = await r.receive({ subject: 'Local transaction fixture' });
  await r.command('/unread', (text) => text.includes('m1'));
  const { code } = await r.propose('/category m1 work');
  const sequence = r.tg.nextUpdate;
  const repeated = r.tg.say(`/confirm ${code}`);
  await until('local decision committed', () => crashed, r.tick);
  await engine.stop();
  r.tg.updates.push({ update_id: sequence, at: r.clock.now().getTime(), message: repeated });
  r.tg.release();
  await r.start();
  await until('local result reported', () => r.texts().some((text) => text.includes(CHAT_TEXT.finished.done)), r.tick);
  assert.equal(r.rows('SELECT user_category FROM triage_results WHERE message_id=?', source.id)[0]?.user_category, 'work');
  assert.equal(r.audit('message.categorized').length, 1);
  assert.equal(r.audit('confirmation.accepted').length, 1);
});

test('GATE-06 one fixed provider refusal does not stop another member', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Provider refusal one' });
  await r.receive({ subject: 'Provider refusal two' });
  let refused = false;
  r.server.fault = ({ name }) => {
    if (name === 'UID MOVE' && !refused) {
      refused = true;
      return { kind: 'reply', tagged: 'NO fixture refuses first move' };
    }
  };
  await r.ready();
  const listing = await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  assert.ok(listing.includes('Provider refusal'));
  const { code } = await r.propose('/archive m1 m2');
  const start = r.texts().length;
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.partial));
  assert.ok(refused);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
  const operations = r.rows("SELECT state FROM operations WHERE kind='archive' ORDER BY id");
  assert.deepEqual(operations.map(({ state }) => state), ['failed', 'done']);
  const report = r.texts().slice(start).join('\n');
  // By their handles: the stored report holds no text of a mail.
  assert.match(report, /^m1: not done/m);
  assert.match(report, /^m2: done/m);
});

test('GATE-07 an unattached SQL request with actor chat cannot be confirmed by its hash prefix', chatTimeout, async (t) => {
  const { payloadHash } = await import('../../src/approval/hash.ts');
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  await r.policy('triage_actions');
  const target = await r.receive({ subject: 'Unbound request fixture' });
  const receipt = r.services.mail.archive(target.id);
  const original = r.rows('SELECT * FROM approval_requests WHERE id=?', receipt.approvalId)[0]!;
  const clone = { ...original, actor: 'chat', id: '00000000-0000-4000-8000-000000000498' } as Parameters<typeof payloadHash>[0];
  const hash = payloadHash(clone);
  using db = sql(r.home);
  db.prepare(`INSERT INTO approval_requests(id,account_id,action,actor,target_message_id,target_key,recipients_json,subject,content_json,created_at,expires_at,payload_sha256)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(clone.id, clone.account_id, clone.action, clone.actor, clone.target_message_id,
    clone.target_key, clone.recipients_json, clone.subject, clone.content_json, clone.created_at, clone.expires_at, hash);
  await r.ready();
  await r.command(`/confirm ${hash.slice(0, 6)}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.deepEqual(r.rows('SELECT request_id FROM approval_decisions WHERE request_id=?', clone.id), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.changes(), []);
});

test('GATE-01 an ordinary six-letter word reaches the model unless it matches a known code', chatTimeout, async (t) => {
  const { localModel } = await import('./chat-harness.ts');
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  const model = await localModel(t, r);
  await r.ready();
  model.steps({ step: 'reply', text: 'Ordinary word received' });
  await r.command('facade', (text) => text.includes('Ordinary word received'));
  const { confirmation } = await r.propose('/remember Earlier fixture');
  await r.command('/cancel');
  using db = sql(r.home);
  const id = '00000000-0000-4000-8000-000000000082';
  // Seed an ended row for lexical recognition. This row can never be approved.
  db.prepare(`INSERT INTO chat_confirmations(id,conversation_id,account_id,bot_revision,kind,content_json,sha256,preview_sha256,state,created_at)
    SELECT ?,conversation_id,account_id,bot_revision,kind,content_json,?,preview_sha256,'preparing',created_at
    FROM chat_confirmations WHERE id=?`).run(id, 'facade' + '0'.repeat(58), confirmation.id!);
  db.prepare("UPDATE chat_confirmations SET state='ended', reason='rejected', decided_at=? WHERE id=?").run(r.clock.now().getTime(), id);
  await r.command('facade', (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.equal(model.asked('step').length, 1);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

for (const change of ['content', 'disable then enable'] as const) {
  test(`GATE-03 ${change} revokes an outstanding code`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    await r.ready();
    const original = r.services.instructions.show().sha256;
    const { code, confirmation } = await r.propose('/remember Revoked by configuration');
    if (change === 'content') r.chats.set(botId, { content: 'metadata' });
    else {
      r.chats.disable(botId);
      r.chats.enable(botId);
    }
    await until('old preview revoked by the bot revision', () => r.rows('SELECT reason FROM chat_confirmations WHERE id=?', confirmation.id!)[0]?.reason === 'revoked', r.tick);
    await r.clock.advance(5_000);
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
    assert.equal(r.audit('confirmation.refused').at(-1)?.outcome, 'nothing_waiting');
    assert.equal(r.services.instructions.show().sha256, original);
  });
}

test('GATE-05 replay after the atomic rule decision does not apply the rule change twice', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  let crashed = false;
  const engine = await r.start({ checkpoint(name) {
    if (name === 'chat.decided' && !crashed) {
      crashed = true;
      throw new Error('fixture crash at the rule decision boundary');
    }
  } });
  const { code, confirmation } = await r.propose('/rule add ' + JSON.stringify({
    name: 'Recovered rule fixture', match: { subject_contains: 'Recovered rule' }, action: { category: 'work' },
  }));
  const sequence = r.tg.nextUpdate;
  const repeated = r.tg.say(`/confirm ${code}`);
  await until('rule decision reaches crash checkpoint', () => crashed, r.tick);
  await engine.stop();
  const committed = r.rows('SELECT state, reason FROM chat_confirmations WHERE id=?', confirmation.id!)[0]!;
  const rules = () => r.rows("SELECT id FROM rules WHERE name='Recovered rule fixture'");
  assert.equal(rules().length, committed.state === 'finished' && committed.reason === 'done' ? 1 : 0);
  r.tg.updates.push({ update_id: sequence, at: r.clock.now().getTime(), message: repeated });
  r.tg.release();
  await r.start();
  const end = await until('rule decision resolved', () => r.rows("SELECT reason FROM chat_confirmations WHERE id=? AND state IN ('ended','finished')", confirmation.id!)[0], r.tick);
  assert.ok(end.reason === 'done' || end.reason === 'interrupted', String(end.reason));
  const report = end.reason === 'done' ? CHAT_TEXT.finished.done : CHAT_TEXT.ended.interrupted;
  await until('rule result reported', () => r.texts().some((text) => text.includes(report)), r.tick);
  assert.equal(rules().length, end.reason === 'done' ? 1 : 0);
  assert.ok(r.audit('confirmation.accepted').length <= 1);
});
