import assert from 'node:assert/strict';
import { hasSweep, sweepChats } from '../../src/app/chat-recovery.ts';
import { test, type TestContext } from 'node:test';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import type { NewChatBot } from '../../src/app/chat-services.ts';
import { recordRefused } from '../../src/storage/chat-senders.ts';
import { getConfirmation } from '../../src/storage/chat-confirmations.ts';
import { immediate } from '../../src/storage/transaction.ts';
import { FakeFeishu, FEISHU_APP } from '../support/fake-feishu.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram } from '../support/fake-telegram.ts';
import { hasCode, seedConfirmation, seedConversation } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

const bot: NewChatBot = { id: 'phone', kind: 'telegram', content: 'full', accountIds: ['a'], userIds: ['42'], chatIds: ['42'] };

async function home(t: TestContext) {
  const f = hubHome(t);
  const telegram = await FakeTelegram.start(f.net, f.clock);
  return { ...f, telegram, fake: telegram.add() };
}
const events = (rows: string[]) => rows.map((row) => row.split(' ')[0]);

test('a bot is asked who it is, stored as disabled and never twice', async (t) => {
  const f = await home(t);
  await f.services.chats.add(bot, { token: CHAT_TELEGRAM_TOKEN });
  const [stored] = f.services.chats.list();
  assert.deepEqual(stored, { id: 'phone', kind: 'telegram', host: null, name: 'mailtrix_test_bot', externalId: '987654321', content: 'full', accountIds: ['a'], userIds: ['42'], chatIds: ['42'], enabled: false, discover: false, state: 'off', lastOkAt: null, lastError: null });
  await assert.rejects(f.services.chats.add({ ...bot, id: 'other' }, { token: CHAT_TELEGRAM_TOKEN }), hasCode('conflict'));
  await assert.rejects(f.services.chats.add(bot, { token: '1:another-token-fixture' }), hasCode('conflict'));
  await assert.rejects(f.services.chats.add({ ...bot, id: 'other' }, { token: '1:another-token-fixture' }), hasCode('auth_failed'));
  for (const wrong of [{ content: 'minimal' }, { accountIds: [] }, { userIds: ['-1'] }, { chatIds: ['abc'] }, { host: 'feishu.cn' }, { kind: 'slack' }, { userIds: Array.from({ length: 21 }, (_, i) => String(i + 1)) }]) {
    await assert.rejects(f.services.chats.add({ ...bot, id: 'other', ...wrong } as NewChatBot, { token: '1:another-token-fixture' }), hasCode('invalid_input'));
  }
  await assert.rejects(f.services.chats.add({ ...bot, id: 'other', accountIds: ['nobody'] }, { token: '1:another-token-fixture' }), hasCode('not_found'));
  assert.ok(!f.rows('SELECT * FROM chat_bots').join().includes(CHAT_TELEGRAM_TOKEN.split(':')[1]!));
  // The reference of a credential is random and can hold these digits.
  assert.ok(!f.rows("SELECT detail_json FROM audit_log WHERE event LIKE 'chat.%'").join().includes('42'));
});

test('every change of access ends what waits for a code', async (t) => {
  const f = await home(t);
  await f.services.chats.add(bot, { token: CHAT_TELEGRAM_TOKEN });
  f.services.chats.enable('phone');
  const conversation = seedConversation(f.db, { bot: 'phone', chat: '42', user: '42' });
  const changes: (() => unknown)[] = [
    () => f.services.chats.allow('phone', { userIds: ['43'], chatIds: ['-100'] }), () => f.services.chats.revoke('phone', { userIds: ['43'] }), () => f.services.chats.set('phone', { content: 'metadata' }),
    () => f.services.chats.disable('phone'),
  ];
  for (const change of changes) {
    const { id } = seedConfirmation(f.db, { conversation, kind: 'instructions', now: f.clock.now().getTime() });
    f.services.chats.allow('phone', { userIds: ['42'] });
    assert.equal(getConfirmation(f.db, id)!.state, 'waiting');
    change();
    assert.equal(getConfirmation(f.db, id)!.reason, 'revoked');
  }
  assert.throws(() => f.services.chats.revoke('phone', { userIds: ['42', '99'] }), hasCode('not_found'));
  assert.deepEqual(f.services.chats.list()[0]!.userIds, ['42']);
  assert.deepEqual(f.services.chats.enable('phone'), { groups: ['-100'] });
  await f.services.chats.remove('phone');
  assert.deepEqual(f.services.chats.list(), []);
  assert.deepEqual(events(f.rows("SELECT event FROM audit_log WHERE event LIKE 'chat.%'")), ['chat.added', 'chat.changed', 'chat.changed', 'chat.changed', 'chat.changed', 'chat.changed', 'chat.changed', 'chat.removed']);
  assert.equal(f.rows("SELECT ref FROM credential_refs WHERE kind = 'channel'").length, 0);
});

test('a copied token is an own item, so either of both can go', async (t) => {
  const f = await home(t);
  await f.services.channels.add({ id: 'alerts', kind: 'telegram', chatId: '42' }, { token: CHAT_TELEGRAM_TOKEN });
  await f.services.chats.add({ ...bot, userIds: [], chatIds: [] }, { channelId: 'alerts' });
  await f.services.channels.remove('alerts');
  assert.deepEqual(await f.services.chats.test('phone'), { name: 'mailtrix_test_bot', externalId: '987654321', sentTo: [] });
  assert.throws(() => f.services.chats.enable('phone'), hasCode('invalid_input'));
  assert.deepEqual(f.services.chats.enable('phone', { discover: true }), { groups: [] });
  assert.throws(() => f.services.chats.enable('phone'), hasCode('invalid_input'));
});

test('the test names a webhook and writes one fixed text into each chat', async (t) => {
  const f = await home(t);
  await f.services.chats.add({ ...bot, chatIds: ['42', '-100'] }, { token: CHAT_TELEGRAM_TOKEN });
  assert.deepEqual((await f.services.chats.test('phone', { send: true })).sentTo, ['-100', '42']);
  assert.deepEqual(f.fake.sent.map(({ text }) => text), [CHAT_TEXT.test, CHAT_TEXT.test]);
  assert.deepEqual(f.rows("SELECT outcome FROM audit_log WHERE event = 'chat.request'"), ['sent', 'sent']);
  f.fake.webhook = 'https://elsewhere.test/hook';
  await assert.rejects(f.services.chats.test('phone'), hasCode('conflict'));
});

test('a Feishu app is found over its own host, and its token stays in memory', async (t) => {
  const f = hubHome(t);
  const feishu = await FakeFeishu.start(f.net, f.clock);
  await f.services.chats.add({ id: 'work', kind: 'feishu', content: 'metadata', accountIds: ['a'], userIds: ['ou_user0000000001'], chatIds: ['oc_private0001'] }, FEISHU_APP);
  const [stored] = f.services.chats.list();
  assert.deepEqual([stored!.host, stored!.name, stored!.externalId], ['feishu.cn', 'Mail bot', feishu.app.openId]);
  await f.services.chats.test('work', { send: true });
  assert.deepEqual(feishu.texts(), [CHAT_TEXT.test]);
  await assert.rejects(f.services.chats.add({ id: 'two', kind: 'feishu', content: 'metadata', accountIds: ['a'] }, { ...FEISHU_APP, app_id: 'cli_other' }), hasCode('auth_failed'));
  const everything = f.rows("SELECT group_concat(detail_json) FROM audit_log").join();
  for (const secret of [FEISHU_APP.app_id, FEISHU_APP.app_secret, ...feishu.tokens.keys()]) assert.ok(!everything.includes(secret));
});

test('a test message that Feishu refused has its row, also if the settings change before it is repeated', async (t) => {
  for (const change of ['none', 'revoked'] as const) {
    const f = hubHome(t);
    const feishu = await FakeFeishu.start(f.net, f.clock);
    await f.services.chats.add({ id: 'work', kind: 'feishu', content: 'metadata', accountIds: ['a'], userIds: ['ou_user0000000001'], chatIds: ['oc_private0001', 'oc_private0002'] }, FEISHU_APP);
    let sent = 0;
    feishu.host.intercept = ({ url: { pathname } }) => {
      if (pathname.endsWith('/messages')) { sent += 1; if (sent === 1) return { status: 400, json: { code: 99991663, msg: 'invalid' } }; }
      // The new token, on which the second attempt waits.
      if (pathname.endsWith('/tenant_access_token/internal') && sent === 1 && change === 'revoked') f.services.chats.revoke('work', { userIds: ['ou_user0000000001'] });
      return undefined;
    };
    const testing = f.services.chats.test('work', { send: true });
    if (change === 'none') await testing; else await assert.rejects(testing, hasCode('conflict'));
    const rows = f.rows("SELECT actor, outcome, json_extract(detail_json, '$.code') FROM audit_log WHERE event = 'chat.request'");
    assert.deepEqual([sent, rows], change === 'none' ? [3, ['cli sent -', 'cli sent -']] : [1, ['cli rejected auth_failed']]);
  }
});

test('the last twenty strangers are kept as ids, and the log gets their number once in an hour', async (t) => {
  const f = await home(t);
  await f.services.chats.add(bot, { token: CHAT_TELEGRAM_TOKEN });
  const refuse = (user: number) => immediate(f.db, () => recordRefused(f.db, 'phone', { userId: String(user), chatId: String(user), chatType: 'private' }, f.clock.now().getTime()));
  for (let user = 1; user <= 25; user += 1) { refuse(user); await f.clock.advance(1000); }
  const senders = f.services.chats.senders('phone');
  assert.equal(senders.length, 20);
  assert.equal(senders[0]!.userId, '25');
  await f.clock.advance(60 * 60 * 1000);
  refuse(25);
  assert.equal(f.services.chats.senders('phone')[0]!.count, 2);
  const logged = () => f.rows("SELECT json_extract(detail_json, '$.count') FROM audit_log WHERE event = 'chat.denied'");
  assert.deepEqual(logged(), ['1', '25']);
  // The last ones come to the log without another message, but not before their hour is over.
  const now = () => f.clock.now().getTime();
  const sweep = () => { if (hasSweep(f.db, now(), () => false)) immediate(f.db, () => { sweepChats(f.db, f.home, now(), () => false); }); };
  refuse(25); refuse(24);
  sweep();
  assert.deepEqual(logged(), ['1', '25']);
  await f.clock.advance(60 * 60 * 1000);
  sweep(); sweep();
  assert.deepEqual(logged(), ['1', '25', '2']);
  refuse(24);
  await f.services.chats.remove('phone');
  assert.deepEqual(logged(), ['1', '25', '2', '1']);
});
