import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';

for (const form of [(word: string) => word, (word: string) => `  confirm ${word.toUpperCase()}  `, (word: string) => `/confirm ${word}`]) {
  test(`GATE-01 an exact local hash authorizes the change once (${form('123abc')})`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    await r.ready();
    const before = r.services.instructions.history().length;
    const { code } = await r.propose('/remember Exact local fixture');
    await r.command('Yes');
    await r.command(`Please confirm ${code} now`);
    assert.equal(r.services.instructions.history().length, before);
    await r.command(form(code), (text) => text.includes(CHAT_TEXT.finished.done));
    await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
    assert.equal(r.services.instructions.history().length, before + 1);
    assert.equal(r.audit('confirmation.accepted').length, 1);
    assert.equal(r.services.audit.verify().ok, true);
  });
}

test('GATE-01 Telegram group mention and the addressed confirmation command', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready({ chatIds: ['-100'] });
  r.tg.say(`@${r.tg.username} /remember Group fixture`, { chat: -100 });
  const preview = await until('group preview with code', () => r.tg.texts(-100).find((text) => CODE_LINE.test(text)), r.tick);
  await until('shown group preview', () => r.audit('confirmation.shown').length, r.tick);
  const code = CODE_LINE.exec(preview)![1]!;
  assert.ok(preview.includes(CHAT_TEXT.codeLine(code, 'group')));
  r.tg.say(`/confirm@${r.tg.username} ${code}`, { chat: -100 });
  await until('confirmed group instructions', () => r.audit('confirmation.finished').length, r.tick);
  assert.equal(r.audit('confirmation.accepted').length, 1);
});

test('GATE-02 changing recipients, subject, body or format binds a different send request and voids the old one', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await r.ready();
  await r.command('/new first@example.test');
  await r.command('/subject First subject');
  await r.command('/body First body');
  let previous = await r.propose('/send');
  let old = previous;
  for (const edit of ['/to second@example.test', '/cc copy@example.test', '/subject Second subject', '/body Second body', '/format plain']) {
    await r.command(edit);
    await until('edit invalidates the original preview', () => r.rows("SELECT id FROM chat_confirmations WHERE id=? AND reason='changed'", old.confirmation.id!).length, r.tick);
    await r.command(`confirm ${previous.code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
    assert.deepEqual(smtp.deliveries, []);
    previous = await r.propose('/send');
    const next = previous;
    assert.notEqual(next.hash, old.hash);
    assert.equal(previous.code, next.hash.slice(0, 6));
    const columns = ['recipients_json', 'subject', 'content_json'] as const;
    assert.ok(columns.some((column) => next.requests[0]?.[column] !== old.requests[0]?.[column]));
    old = next;
  }
});

test('GATE-03 five wrong codes, late code, cancellation, supersession and expiry across sleep', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const before = r.services.instructions.history().length;
  const { code } = await r.propose('/remember Never committed');
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await r.tick();
    r.say(`/confirm ${wrong}`);
    await until('wrong-code audit row', () => r.audit('confirmation.refused').length === i + 1, r.tick);
    assert.equal(r.audit('confirmation.refused').at(-1)?.outcome, 'wrong_code');
  }
  await until('attempts exhaustion', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='attempts'").length, r.tick);
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.ok(r.rows('SELECT text FROM chat_entries WHERE role=?', 'user').every(({ text }) => !String(text).includes(code) && !String(text).includes(wrong)));
  await r.propose('/remember Cancelled');
  await r.command('/cancel');
  await r.propose('/remember Superseded');
  const last = await r.propose('/remember Expires');
  await r.clock.jump(16 * 60_000);
  await r.command(`/confirm ${last.code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  const reasons = r.rows('SELECT reason FROM chat_confirmations').map(({ reason }) => reason);
  for (const reason of ['attempts', 'rejected', 'superseded', 'expired']) assert.ok(reasons.includes(reason), reason);
  assert.equal(r.services.instructions.history().length, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

test('GATE-04 a delivered code from an unclear preview cannot be used', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  let dropped = false;
  r.telegram.host.after = ({ url, body }, answer) => {
    if (url.pathname.endsWith('/sendMessage') && CODE_LINE.test(String(JSON.parse(body).text)) && !dropped) {
      dropped = true;
      return 'drop';
    }
    return answer;
  };
  const before = r.services.instructions.history().length;
  r.say('/remember Must stay unconfirmed');
  const visible = await until('preview seen by vendor', () => r.texts().find((text) => CODE_LINE.test(text)), r.tick);
  await until('preview invalidation', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='not_shown'").length, r.tick);
  await r.command(`/confirm ${CODE_LINE.exec(visible)![1]}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.equal(r.services.instructions.history().length, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

for (const point of ['chat.before_decision', 'chat.decided', 'chat.request_done', 'chat.finished', 'chat.reported'] as const) {
  test(`GATE-05 restart and replay after ${point} cannot dispatch a request twice`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    const smtp = await r.smtp();
    await r.configureSmtp(smtp);
    await r.policy('gated_send');
    await r.add();
    r.chats.enable(botId);
    let hit = false;
    const first = await r.start({ checkpoint(name, context) {
      if (name !== point || hit) return;
      assert.equal(context.botId, botId);
      hit = true;
      throw new Error('fixture interruption');
    } });
    await r.command('/new recipient@example.test');
    await r.command('/subject Crash fixture');
    await r.command('/body Text to send at most once');
    const { code } = await r.propose('/send');
    const offset = r.tg.nextUpdate;
    const message = r.tg.say(`/confirm ${code}`);
    await until(point, () => hit, r.tick);
    await first.stop();
    r.tg.updates.push({ update_id: offset, at: r.clock.now().getTime(), message });
    r.tg.release();
    await r.start();
    await until('confirmation resolved after restart', () => r.rows("SELECT reason FROM chat_confirmations WHERE state IN ('ended','finished')")[0]?.reason, r.tick);
    const { reason } = r.rows('SELECT reason FROM chat_confirmations')[0]!;
    const report = reason === 'interrupted' ? CHAT_TEXT.ended.interrupted : CHAT_TEXT.finished[reason as keyof typeof CHAT_TEXT.finished];
    assert.ok(report, String(reason));
    await until('final user-visible report', () => r.texts().some((text) => text.includes(report)), r.tick);
    assert.ok(r.audit('confirmation.accepted').length <= 1);
    assert.ok(smtp.deliveries.length <= 1);
    assert.ok(r.rows('SELECT id FROM operations').length <= 1);
    if (reason === 'done') assert.equal(smtp.deliveries.length, 1);
    assert.equal(r.services.audit.verify().ok, true);
  });
}

test('GATE-06 a batch hash binds order and approving archives the exact targets', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Batch Alpha' });
  await r.receive({ subject: 'Batch Bravo' });
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const previewStart = r.texts().length;
  const { code, hash, requests } = await r.propose('/archive m2 m1');
  const shown = r.texts().slice(previewStart).join('\n');
  for (const name of ['Batch Alpha', 'Batch Bravo']) assert.ok(shown.includes(name));
  const shownHandles = r.rows('SELECT handles_json FROM chat_conversations')[0]!;
  const { messages } = JSON.parse(String(shownHandles.handles_json));
  assert.deepEqual(requests.map(({ target_message_id }) => String(target_message_id)), [String(messages.m2), String(messages.m1)]);
  assert.equal(code, hash.slice(0, 6));
  assert.deepEqual(r.changes(), []);
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  assert.equal(r.rows("SELECT id FROM operations WHERE kind='archive'").length, 2);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 2);
});

test('GATE-07 lowering policy after preview prevents all provider effects', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await r.ready();
  await r.command('/new recipient@example.test');
  await r.command('/subject Policy fixture');
  await r.command('/body Must stay local');
  const { code } = await r.propose('/send');
  await r.policy('read_only');
  r.say(`/confirm ${code}`);
  await until('confirmation ended after policy change', () => r.rows("SELECT reason FROM chat_confirmations WHERE state='ended'")[0]?.reason, r.tick);
  assert.equal(r.rows('SELECT reason FROM chat_confirmations')[0]?.reason, 'changed');
  assert.deepEqual(smtp.deliveries, []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

for (const change of ['terminal edit', 'discard', 'terminal approval', 'terminal rejection'] as const) {
  test(`GATE-07 ${change} prevents an outstanding chat code from sending`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    const smtp = await r.smtp();
    await r.configureSmtp(smtp);
    await r.policy('gated_send');
    await r.ready();
    await r.command('/new test-recipient@example.test');
    await r.command('/subject Terminal race fixture');
    await r.command('/body A prepared body');
    const { code, requests } = await r.propose('/send');
    const draft = r.services.drafts.list('primary')[0]!;
    const request = requests[0]!;
    const id = String(request.id);
    assert.ok(!r.notifier.delivered.some((notice) => JSON.stringify(notice).includes(id)), 'a waiting chat preview must not produce an approval reminder');
    if (change === 'terminal edit') r.services.drafts.update(draft.id, 'Changed at terminal');
    if (change === 'discard') r.services.drafts.discard(draft.id);
    if (change === 'terminal approval') assert.equal((await r.approve(id)).state, 'done');
    if (change === 'terminal rejection') r.services.approvals.reject(id);
    r.say(`/confirm ${code}`);
    const expected = change === 'terminal approval' || change === 'terminal rejection' ? 'withdrawn' : 'changed';
    await until(`waiting code ends as ${expected}`, () => r.rows('SELECT reason FROM chat_confirmations')[0]?.reason === expected, r.tick);
    assert.equal(smtp.deliveries.length, change === 'terminal approval' ? 1 : 0);
    assert.deepEqual(r.audit('confirmation.accepted'), []);
  });
}

test('GATE-07 equal open terminal and chat requests retain separate owners and decisions', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  const target = await r.receive({ subject: 'Equal archive fixture' });
  const local = r.services.mail.archive(target.id);
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  const { code, requests } = await r.propose('/archive m1');
  const chat = requests[0]!;
  assert.notEqual(chat.id, local.approvalId);
  assert.equal(chat.actor, 'chat');
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  assert.equal(r.rows('SELECT decision FROM approval_decisions WHERE request_id=?', local.approvalId).length, 0);
  assert.equal(r.rows('SELECT decision FROM approval_decisions WHERE request_id=?', chat.id!)[0]?.decision, 'approved');
});

test('GATE-03 a listed user in a different conversation cannot confirm, and revocation invalidates the preview', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready({ chatIds: ['42', '-100'], userIds: ['42', '43'] });
  const before = r.services.instructions.show().sha256;
  const { code } = await r.propose('/remember Bound conversation');
  r.tg.say(`/confirm ${code}`, { from: 43, chat: 42 });
  r.tg.say(`/confirm ${code}`, { from: 42, chat: -100 });
  await until('other conversations refused', () => r.audit('confirmation.refused').length >= 2, r.tick);
  assert.equal(r.services.instructions.show().sha256, before);
  r.chats.revoke(botId, { userIds: ['42'] });
  await until('revoked confirmation ended', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='revoked'").length, r.tick);
  r.tg.say(`/confirm ${code}`);
  const next = r.tg.nextUpdate;
  await until('revoked message consumed', () => r.tg.polls.some(({ offset }) => (offset ?? 0) >= next), r.tick);
  assert.equal(r.services.instructions.show().sha256, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

test('GATE-04 a crash after delivering a preview part does not make its code valid on restart', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  let crashed = false;
  const first = await r.start({ checkpoint(name) {
    if (name === 'chat.part_sent' && !crashed) {
      crashed = true;
      throw new Error('fixture interruption while showing');
    }
  } });
  const before = r.services.instructions.show().sha256;
  r.say('/remember Preview interrupted');
  await until('part accepted before interruption', () => crashed, r.tick);
  const confirmation = r.rows('SELECT sha256 FROM chat_confirmations')[0]!;
  await first.stop();
  await r.start();
  await until('interrupted preview invalidated', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='not_shown'").length, r.tick);
  await r.command(`/confirm ${String(confirmation.sha256).slice(0, 6)}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.equal(r.services.instructions.show().sha256, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

test('GATE-06 if a target is unknown, a batch cannot archive even its valid member', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Valid batch member' });
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  assert.ok(!CODE_LINE.test(await r.command('/archive m1 m999999')));
  assert.deepEqual(r.rows("SELECT id FROM chat_confirmations WHERE state IN ('waiting','accepted')"), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.changes(), []);
});

test('GATE-06 revocation after the first batch member stops the rest', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'First revocation fixture' });
  await r.receive({ subject: 'Second revocation fixture' });
  let revoked = false;
  await r.ready({}, { checkpoint(name) {
    if (name === 'chat.request_done' && !revoked) {
      revoked = true;
      r.chats.revoke(botId, { userIds: ['42'] });
    }
  } });
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const { code } = await r.propose('/archive m1 m2');
  r.say(`/confirm ${code}`);
  await until('partially completed batch', () => r.rows("SELECT id FROM chat_confirmations WHERE state='finished' AND reason='partial'").length, r.tick);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
  assert.equal(r.rows('SELECT id FROM operations').length, 1);
  assert.equal(r.rows("SELECT request_id FROM approval_decisions WHERE decision='rejected'").length, 1);
});

test('GATE-04 a correct code received during an unfinished preview cannot approve it or consume an attempt', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const before = r.services.instructions.show().sha256;
  const latch = Promise.withResolvers<void>();
  let inFlight = false;
  r.telegram.host.intercept = async ({ url, body }) => {
    if (url.pathname.endsWith('/sendMessage') && CODE_LINE.test(String(JSON.parse(body).text))) {
      inFlight = true;
      await latch.promise;
    }
  };
  const start = r.texts().length;
  r.say('/remember Entire preview first');
  try {
    await until('final preview part held by vendor', () => inFlight);
    const confirmation = r.rows("SELECT sha256 FROM chat_confirmations WHERE state='preparing'")[0]!;
    const code = String(confirmation.sha256).slice(0, 6);
    r.say(`/confirm ${code}`);
    await until('early code refused', () => r.audit('confirmation.refused').length);
    assert.equal(r.audit('confirmation.refused').at(-1)?.outcome, 'not_shown_yet');
    assert.equal(r.rows('SELECT attempts FROM chat_confirmations')[0]?.attempts, 0);
    assert.equal(r.services.instructions.show().sha256, before);
    assert.deepEqual(r.audit('confirmation.accepted'), []);
  } finally {
    latch.resolve();
  }
  await until('early code refusal visible', () => r.texts().slice(start).some((text) => text.includes(CHAT_TEXT.notShownYet)), r.tick);
});

test('GATE-05 unknown SMTP delivery is reported and never retried after restart', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await r.add();
  r.chats.enable(botId);
  let interrupted = false;
  const first = await r.start({ checkpoint(name) {
    if (name === 'operation.answered' && !interrupted) {
      interrupted = true;
      throw new Error('fixture interruption after the remote send');
    }
  } });
  smtp.fault = ({ name }) => name === 'MESSAGE' ? { kind: 'accepted', then: 'close' } : undefined;
  await r.command('/new recipient@example.test');
  await r.command('/subject Unknown delivery fixture');
  await r.command('/body Confirmed delivery might have happened.');
  const { code } = await r.propose('/send');
  const offset = r.tg.nextUpdate;
  const response = r.tg.say(`/confirm ${code}`);
  await until('SMTP accepted the bytes', () => smtp.deliveries.length, r.tick);
  await first.stop();
  r.tg.updates.push({ update_id: offset, at: r.clock.now().getTime(), message: response });
  r.tg.release();
  await r.start();
  await until('unknown result reported', () => r.texts().some((text) => text.includes(CHAT_TEXT.finished.unknown)), () => r.clock.advance(30_000));
  assert.equal(smtp.deliveries.length, 1);
  assert.equal(r.rows("SELECT id FROM operations WHERE kind='send' AND state='unknown'").length, 1);
});

test('GATE-07 daemon scan does not produce an approval-waiting notice for a visible chat preview', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.receive({ subject: 'Waiting notice fixture' });
  await r.policy('triage_actions');
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1'));
  await r.propose('/archive m1');
  await r.run();
  assert.deepEqual(r.rows("SELECT id FROM notifications WHERE topic='approval_waiting'"), []);
  assert.deepEqual(r.changes(), []);
});

test('GATE-06 lowering the policy between batch members leaves the first committed and prevents the second', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  for (const subject of ['Batch policy Alpha', 'Batch policy Beta']) await r.receive({ subject });
  let lowered = false;
  await r.ready({}, { async checkpoint(name) {
    if (name === 'chat.request_done' && !lowered) {
      lowered = true;
      await r.policy('read_only');
    }
  } });
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const { code } = await r.propose('/archive m1 m2');
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.partial));
  assert.ok(lowered);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
});

test('GATE-02 provider options and rule content change the exact preview hash, including batch order', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.configureSmtp(await r.smtp());
  await r.policy('gated_send');
  for (const subject of ['Hash Alpha', 'Hash Beta']) await r.receive({ subject });
  r.server.mailbox('First Folder');
  r.server.mailbox('Second Folder');
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const rule = (category: string) => '/rule add ' + JSON.stringify({ name: 'Hash rule', match: { subject_contains: 'Hash' }, action: { category } });
  for (const [a, b] of [
    ['/label m1 First', '/label m1 Second'],
    ['/move m1 First Folder', '/move m1 Second Folder'],
    ['/delete m1', '/delete m1 permanent'],
    ['/archive m1 m2', '/archive m2 m1'],
    [rule('work'), rule('personal')],
  ] as const) {
    const first = await r.propose(a);
    const second = await r.propose(b);
    assert.notEqual(first.hash, second.hash);
    assert.notEqual(first.confirmation.id, second.confirmation.id);
    assert.deepEqual(r.rows('SELECT reason FROM chat_confirmations WHERE id=?', first.confirmation.id!).map(({ reason }) => reason), ['superseded']);
    await r.command('/cancel');
  }
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
});

test('GATE-03 a code belonging to another bot remains pending on its issuing bot', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const token = '987654997:second-chat-code-fixture';
  const other = r.telegram.add(token, 'different_fixture_bot');
  await r.add();
  await r.chats.add({ id: 'second-fixture', kind: 'telegram', content: 'full', accountIds: ['primary'], userIds: ['42'], chatIds: ['42'] }, { token });
  r.chats.enable(botId);
  r.chats.enable('second-fixture');
  await r.start();
  await until('second bot polls', () => other.polls.length, r.tick);
  const { code, confirmation } = await r.propose('/remember First bot only');
  other.say(`/confirm ${code}`);
  await until('other bot reports nothing waiting', () => other.texts().some((text) => text.includes(CHAT_TEXT.nothingWaiting)), r.tick);
  assert.equal(r.rows('SELECT state FROM chat_confirmations WHERE id=?', confirmation.id!)[0]?.state, 'waiting');
  assert.equal(r.audit('confirmation.refused').at(-1)?.outcome, 'nothing_waiting');
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

test('GATE-03 confirmation at its exact expiry is refused even if the sweep has not run', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const before = r.services.instructions.show().sha256;
  const { code, confirmation } = await r.propose('/remember Expiry boundary fixture');
  await r.clock.jump(Number(confirmation.expires_at) - r.clock.now().getTime());
  r.say(`/confirm ${code}`);
  await until('expired at its exact deadline', () => r.rows('SELECT reason FROM chat_confirmations WHERE id=?', confirmation.id!)[0]?.reason === 'expired');
  assert.equal(r.services.instructions.show().sha256, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});

test('GATE-06 a member that is gone before the decision is named and does not stop the other one', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Batch unaffected member' });
  const changed = await r.receive({ subject: 'Batch disappearing member' });
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const { code } = await r.propose('/archive m1 m2');
  r.server.inbox.messages.splice(r.server.inbox.messages.indexOf(changed.remote), 1);
  await r.run();
  const report = await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.partial));
  assert.match(report, /^m1: not done/m);
  assert.match(report, /^m2: done/m);
  assert.deepEqual(r.rows('SELECT state, outcome FROM operations ORDER BY id').map(({ state, outcome }) => [state, outcome]), [['failed', 'gone'], ['done', 'done']]);
  assert.equal(r.server.mailbox(r.folders.archive).messages.length, 1);
});

test('GATE-06 a batch that is refused at the decision has no effect at all', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  for (const subject of ['Batch refused Alpha', 'Batch refused Beta']) await r.receive({ subject });
  await r.ready();
  await r.command('/unread', (text) => text.includes('m1') && text.includes('m2'));
  const { code, confirmation, requests } = await r.propose('/archive m1 m2');
  await r.policy('read_only');
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.ended.changed));
  assert.equal(r.rows('SELECT reason FROM chat_confirmations WHERE id=?', confirmation.id!)[0]?.reason, 'changed');
  for (const { id } of requests) assert.equal(r.rows('SELECT decision FROM approval_decisions WHERE request_id=?', id!)[0]?.decision, 'rejected');
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
});

test('GATE-07 an open MCP request and one of another conversation are not reused', chatTimeout, async (t) => {
  const { writeMcp } = await import('./write-mcp-harness.ts');
  const r = await chatRig(t);
  await r.policy('triage_actions');
  const target = await r.receive({ subject: 'Shared target fixture' });
  const mcp = await writeMcp(t, r.home, ['primary']);
  const agent = await mcp.call('archive_email', { message_id: target.id });
  await r.ready({ chatIds: ['42', '43'], userIds: ['42', '43'] });
  await r.command('/unread', (text) => text.includes('m1'));
  const first = await r.propose('/archive m1');
  r.tg.say('/unread', { from: 43 });
  await until('second conversation receives the target', () => r.tg.texts(43).some((text) => text.includes('m1')), r.tick);
  r.tg.say('/archive m1', { from: 43 });
  await until('independent second proposal', () => r.rows("SELECT id FROM chat_confirmations WHERE state='waiting'").length === 2, r.tick);
  const ids = r.rows('SELECT id, actor FROM approval_requests ORDER BY actor');
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids.map(({ id }) => id)).size, 3);
  assert.deepEqual(ids.map(({ actor }) => actor), ['chat', 'chat', 'mcp']);
  assert.equal(ids.find(({ actor }) => actor === 'mcp')?.id, agent.approval_id);
  assert.notEqual(first.requests[0]?.id, agent.approval_id);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
});
