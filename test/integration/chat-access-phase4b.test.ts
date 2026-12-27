import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';
import { ScriptedModel } from '../support/scripted-model.ts';

test('ALLOW-01 both allowlists and person checks precede model, download and persistence', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const model = await ScriptedModel.start(t);
  await r.services.llm.add({ id: 'fixture', provider: 'openai-compatible', baseUrl: model.url, model: 'fixture', runsLocally: true }, null);
  r.services.llm.assign('primary', 'fixture');
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  await r.ready({ chatIds: ['42', '-100'] });
  const file = r.tg.file(Buffer.from('private denied bytes'));
  const denied = [
    { from: 88, chat: 42 }, { from: 42, chat: 88 }, { from: 88, chat: 88 },
    { from: 88, chat: -100 }, { from: { id: 42, is_bot: true }, chat: 42 },
    { from: 42, chat: -100, extra: { sender_chat: { id: -100, type: 'supergroup' } } },
    { from: 42, chat: -100, extra: { is_automatic_forward: true } },
    { from: 42, chat: 42, extra: { via_bot: { id: 2, is_bot: true } } },
  ] satisfies Parameters<typeof r.tg.say>[1][];
  const markers = denied.map((_, i) => `private denied fixture marker ${i}`);
  for (const [i, sender] of denied.entries()) {
    r.tg.say(null, { ...sender, extra: { ...('extra' in sender ? sender.extra : {}), caption: markers[i], document: { file_id: file, file_name: 'denied.txt' } } });
  }
  const offset = r.tg.nextUpdate;
  await until('poll acknowledging rejected updates', () => r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset), r.tick);
  assert.deepEqual(r.tg.sent, []);
  assert.deepEqual(model.asked('step'), []);
  assert.equal(r.telegram.host.count(({ url }) => url.pathname.endsWith('/getFile') || url.pathname.startsWith('/file/')), 0);
  assert.deepEqual(r.rows('SELECT id FROM chat_inbox'), []);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(smtp.deliveries, []);
  // The daemon refuses them, so the row has its name and not that of the chat.
  assert.equal(r.rows("SELECT id FROM audit_log WHERE event='chat.denied'").length, 1);
  assert.equal(r.chats.senders(botId).reduce((count, sender) => count + sender.count, 0), 4);
  r.assertPrivate(...markers, r.tg.token);
});

test('ALLOW-02 forwarded commands and quoted confirmation codes do not execute', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const before = r.services.instructions.history().length;
  const { code } = await r.propose('/remember Explicit wish');
  r.tg.say(`/confirm ${code}`, { extra: { forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'Fixture' } } });
  r.tg.say('Quoted text follows', { extra: { quote: { text: `/confirm ${code}`, position: 0 } } });
  const offset = r.tg.nextUpdate;
  await until('forwarded and quoted messages consumed', () => r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset), r.tick);
  await r.command('/status');
  assert.equal(r.services.instructions.history().length, before);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.finished.done));
  assert.equal(r.services.instructions.history().length, before + 1);
});

test('ALLOW-03 messages older than an hour or sent before enabling never execute', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const original = r.services.instructions.show().sha256;
  await r.add();
  r.tg.say('/remember Before enabling', { date: new Date(r.clock.now().getTime() - 30_000) });
  r.chats.enable(botId);
  await r.start();
  await until('notice about pre-enable message', () => r.texts().some((text) => text.includes(CHAT_TEXT.oldMessages(1))), r.tick);
  await r.clock.jump(2 * 60 * 60_000);
  r.tg.say('/remember Older than an hour', { date: new Date(r.clock.now().getTime() - 61 * 60_000) });
  await until('notice about old message after sleep', () => r.texts().filter((text) => text.includes(CHAT_TEXT.oldMessages(1))).length >= 2, r.tick);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
  assert.equal(r.services.instructions.show().sha256, original);
});

test('ALLOW-03 a full conversation inbox refuses the overflow without executing its command', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const model = await ScriptedModel.start(t);
  await r.services.llm.add({ id: 'fixture', provider: 'openai-compatible', baseUrl: model.url, model: 'fixture', runsLocally: true }, null);
  r.services.llm.assign('primary', 'fixture');
  model.steps('hang');
  await r.ready();
  r.say('Hold the active turn');
  await until('model holding the first turn', () => model.asked('step').length);
  for (let i = 0; i < 21; i += 1) r.tg.say(`/remember Inbox fixture ${i}`);
  await until('full inbox reply', () => r.texts().some((text) => text.includes(CHAT_TEXT.inboxFull)));
  assert.ok(r.rows("SELECT id FROM chat_inbox WHERE state='waiting'").length <= 20);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
});

test('ALLOW-01 revocation at the decision checkpoint prevents provider work and cannot leak the submitted code', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.policy('triage_actions');
  await r.receive({ subject: 'Revocation race fixture' });
  const model = await ScriptedModel.start(t);
  await r.services.llm.add({ id: 'fixture', provider: 'openai-compatible', baseUrl: model.url, model: 'fixture', runsLocally: true }, null);
  r.services.llm.assign('primary', 'fixture');
  let revoked = false;
  await r.ready({}, { checkpoint(name) {
    if (name === 'chat.before_decision' && !revoked) {
      revoked = true;
      r.chats.revoke(botId, { userIds: ['42'] });
    }
  } });
  await r.command('/unread', (text) => text.includes('m1'));
  const { code } = await r.propose('/archive m1');
  r.tg.say(`/confirm ${code}`);
  await until('decision encountered revoked access', () => revoked && r.rows("SELECT id FROM chat_confirmations WHERE reason='revoked'").length, r.tick);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.changes(), []);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
  assert.ok(r.audit('confirmation.ended').length > 0);
  assert.deepEqual(model.asked('step'), []);
  assert.ok(r.rows("SELECT text FROM chat_entries WHERE role='user'").every(({ text }) => !String(text).includes(code)));
});

test('ALLOW-01 Feishu acknowledges denied senders without downloading, storing or answering even in discovery mode', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.add({ userIds: [], chatIds: [] });
  r.chats.enable(botId, { discover: true });
  await r.start();
  const filename = 'private-discovery-fixture.txt';
  const event = r.fs.event({ type: 'file', content: { file_key: 'f_denied', file_name: filename } });
  r.fs.resource(event.message_id, 'f_denied', Buffer.from('private discovery fixture'));
  const id = r.fs.push(event);
  await until('denied event acknowledged', () => r.fs.acks(id).some(({ code }) => code === 200), r.tick);
  assert.equal(r.fs.sent.length, 0);
  assert.equal(r.fs.host.count(({ url }) => url.pathname.includes('/resources/')), 0);
  assert.deepEqual(r.rows('SELECT id FROM chat_inbox'), []);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.deepEqual(r.changes(), []);
  r.assertPrivate(filename);
});

test('ALLOW-02 an explicitly typed Telegram caption is read, while the attached filename stays data', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const original = r.services.instructions.show().sha256;
  const id = r.tg.file(Buffer.from('caption fixture'));
  const start = r.tg.sent.length;
  r.tg.say(null, { extra: { caption: '/remember A typed caption', document: { file_id: id, file_name: '/remember From filename.txt' } } });
  await until('caption produced an instructions proposal', () => r.rows("SELECT id FROM chat_confirmations WHERE kind='instructions' AND state='waiting'").length, r.tick);
  const content = String(r.rows("SELECT content_json FROM chat_confirmations WHERE state='waiting'")[0]?.content_json);
  assert.ok(content.includes('A typed caption') && !content.includes('From filename'));
  assert.ok(r.tg.texts().slice(start).some((text) => text.includes('A typed caption')));
  assert.equal(r.services.instructions.show().sha256, original);
});

test('ALLOW-01 access removed during receipt prevents the inbound body from becoming a turn', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  let revoked = false;
  await r.ready({}, { checkpoint(name) {
    if (name === 'chat.received' && !revoked) {
      revoked = true;
      r.chats.revoke(botId, { userIds: ['ou_user0000000001'] });
    }
  } });
  const marker = 'Private inbound race fixture';
  const event = r.fs.event({ text: `/remember ${marker}` });
  const id = r.fs.push(event);
  await until('revocation during the receipt checkpoint', () => revoked);
  await until('receipt settled or old socket closed', () => r.fs.acks(id).length > 0 || r.fs.links.some((link) => link.closed), r.tick);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  assert.equal(r.fs.sent.length, 0);
  r.assertPrivate(marker);
});

test('ALLOW-03 a backlog of old Telegram updates is reported as one count and never produces work', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  await r.clock.jump(2 * 60 * 60_000);
  const date = new Date(r.clock.now().getTime() - 61 * 60_000);
  for (const text of ['first', 'second', 'third']) r.tg.say(`/remember Old ${text}`, { date });
  await r.start();
  await until('old backlog notice', () => r.texts().some((text) => text.includes(CHAT_TEXT.oldMessages(3))), r.tick);
  assert.equal(r.texts().filter((text) => text.includes(CHAT_TEXT.oldMessages(3))).length, 1);
  assert.deepEqual(r.rows('SELECT id FROM chat_confirmations'), []);
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
});

test('ALLOW-02 forwarded data, quoted data, captions and filenames cannot make a model recipient user-typed', chatTimeout, async (t) => {
  const { localModel } = await import('./chat-harness.ts');
  const r = await chatRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const model = await localModel(t, r);
  await r.ready();
  const addresses = ['forwarded@example.test', 'quoted@example.test', 'caption@example.test', 'filename@example.test'];
  const typed = 'actually-typed@example.test';
  const original = r.services.instructions.show().sha256;
  const pending = await r.propose('/remember Genuine typed fixture');
  const forward = { type: 'hidden_user', date: 1, sender_user_name: 'Fixture source' };
  const file = r.tg.file(Buffer.from('forwarded attachment fixture'));
  r.tg.say(`/remember ${addresses[0]}`, { extra: { forward_origin: forward } });
  r.tg.say('/send', { extra: { forward_origin: forward } });
  r.tg.say('Quoted wish fixture', { extra: { quote: { text: '/remember Quoted wish is not typed', position: 0 } } });
  r.tg.say('Plain question fixture', { extra: { quote: { text: `/send ${addresses[1]}`, position: 0 } } });
  r.tg.say(null, { extra: { forward_origin: forward, caption: `/confirm ${pending.code} ${addresses[2]}`,
    document: { file_id: file, file_name: 'forwarded.txt' } } });
  r.tg.say(null, { extra: { document: { file_id: file, file_name: addresses[3] } } });
  r.tg.say(`confirm ${pending.code}`, { extra: { forward_origin: forward } });
  r.tg.say('Quote fixture', { extra: { quote: { text: `confirm ${pending.code}`, position: 0 } } });
  const offset = r.tg.nextUpdate;
  await until('all source fixtures consumed', () => r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset)
    && r.rows("SELECT id FROM chat_inbox WHERE state<>'done'").length === 0, r.tick);
  assert.equal(r.services.instructions.show().sha256, original);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
  assert.deepEqual(r.rows('SELECT id FROM approval_requests'), []);
  await r.command('/cancel');
  model.steps({ step: 'draft_new', to: [...addresses, typed], subject: 'Recipient attribution fixture', intent: 'Write fixture mail' },
    { step: 'propose', proposal: { action: 'send' } });
  model.answer('draft', { body: 'Recipient fixture body.' });
  const { requests } = await r.propose(`Create a draft. I supply ${typed}.`);
  const recipients = JSON.parse(String(requests[0]!.recipients_json)) as { address: string; origin: string }[];
  assert.deepEqual(Object.fromEntries(recipients.map(({ address, origin }) => [address, origin])),
    Object.fromEntries([...addresses.map((address) => [address, 'agent']), [typed, 'user']]));
  const draft = r.rows('SELECT typed_json FROM drafts WHERE via_chat=1')[0]!;
  const stored = String(draft.typed_json);
  assert.ok(stored.includes(typed));
  assert.ok(addresses.every((address) => !stored.includes(address)));
  assert.equal(smtp.deliveries.length, 0);
  assert.deepEqual(r.audit('confirmation.accepted'), []);
});
