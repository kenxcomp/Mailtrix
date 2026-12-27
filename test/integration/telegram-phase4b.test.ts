import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { refusal } from '../support/fake-telegram.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';
import { sql } from './write-harness.ts';

for (const point of ['chat.received', 'chat.stored'] as const) {
  test(`TG-01 ${point} preserves a single turn and does not confirm an uncommitted offset`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    await r.add();
    r.chats.enable(botId);
    let crashed = false;
    const offset = r.tg.nextUpdate;
    const storedAtAcknowledgment: number[] = [];
    r.telegram.host.intercept = ({ url, body }) => {
      if (url.pathname.endsWith('/getUpdates') && Number(JSON.parse(body).offset ?? 0) > offset) {
        storedAtAcknowledgment.push(r.rows('SELECT id FROM chat_inbox WHERE external_key=?', String(offset)).length);
      }
    };
    const first = await r.start({ checkpoint(name, context) {
      if (name !== point || crashed) return;
      assert.equal(context.botId, botId);
      crashed = true;
      throw new Error('fixture interruption');
    } });
    const message = r.tg.say('/help');
    await until(point, () => crashed, r.tick);
    await first.stop();
    assert.ok(r.tg.polls.every((poll) => (poll.offset ?? 0) <= offset) ||
      r.rows('SELECT id FROM chat_inbox WHERE external_key=?', String(offset)).length === 1);
    r.tg.updates.push({ update_id: offset, at: r.clock.now().getTime(), message });
    r.tg.release();
    await r.start();
    await until('offset acknowledging the committed update', () => r.tg.polls.some((poll) => (poll.offset ?? 0) > offset), r.tick);
    await until('one completed inbox message', () => r.rows("SELECT id FROM chat_inbox WHERE external_key=? AND state='done'", String(offset)).length, r.tick);
    await until('help response', () => r.tg.texts().some((line) => line.includes('/help')), r.tick);
    assert.ok(storedAtAcknowledgment.length > 0 && storedAtAcknowledgment.every((count) => count === 1));
    assert.equal(r.tg.texts().filter((line) => line.includes('/help')).length, 1);
    assert.deepEqual(r.tg.polls[0] && [r.tg.polls[0].timeout, r.tg.polls[0].limit, r.tg.polls[0].allowed], [50, 20, ['message']]);
  });
}

test('TG-01 a stale cursor cannot hide updates after the vendor restarts numbering', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  using db = sql(r.home);
  db.prepare('UPDATE chat_bots SET cursor=?, cursor_at=? WHERE id=?').run('900000', r.clock.now().getTime() - 7 * 86_400_000, botId);
  await r.tick();
  r.tg.nextUpdate = 17;
  r.tg.say('/help');
  await r.start();
  assert.equal(r.tg.polls[0]?.offset, null);
  await until('new numbering committed', () => r.rows('SELECT id FROM chat_inbox WHERE external_key=?', '17').length, r.tick);
});

for (const status of [401, 404, 409, 429, 503, 'cut', 'malformed', 'oversized', 'hang'] as const) {
  test(`TG-02 recovers or parks after a ${status} poll response`, chatTimeout, async (t) => {
    const r = await chatRig(t);
    await r.add();
    r.chats.enable(botId);
    const isPoll = ({ url }: { url: URL }) => url.pathname.endsWith('/getUpdates');
    r.telegram.host.intercept = (request) => {
      if (!isPoll(request)) return;
      if (status === 'malformed') return { body: '{' };
      if (status === 'oversized') return { body: 'x'.repeat(10 * 1024 * 1024) };
      if (typeof status === 'string') return status;
      return refusal(status, `poll error https://api.telegram.org/bot${r.tg.token}/getUpdates`, status === 429 ? { retry_after: 25 } : undefined);
    };
    if (status === 409) r.tg.webhook = 'https://example.test/bot-hook';
    const engine = await r.open();
    await engine.start();
    await until('first attempted vendor poll', () => r.telegram.host.count(isPoll), r.tick);
    const state = status === 401 || status === 404 ? 'auth_failed' : status === 409 ? 'conflict' : 'backoff';
    if (status === 'hang') await r.clock.jump(10 * 60_000);
    else await until(`bot state ${state}`, () => r.chats.list()[0]?.state === state);
    const count = r.telegram.host.count(isPoll);
    r.telegram.host.intercept = () => undefined;
    if (state === 'auth_failed') {
      await r.clock.advance(20_000);
      assert.equal(r.telegram.host.count(isPoll), count);
      r.chats.set(botId, { content: 'metadata' });
    }
    if (status === 429) {
      const at = r.telegram.host.requests.find(isPoll)!.at;
      await r.clock.advance(10_000);
      assert.equal(r.telegram.host.count(isPoll), count);
      await until('retry after the vendor deadline', () => r.tg.polls[0], r.tick);
      assert.ok(r.tg.polls[0]!.at - at >= 25_000);
    } else {
      if (status === 409) {
        assert.equal(r.tg.webhook, 'https://example.test/bot-hook');
        r.tg.webhook = '';
      }
      await until('normal polling resumes', () => r.tg.polls[0], async () => { await r.clock.advance(10_000); });
    }
    assert.equal(r.telegram.host.count(({ url }) => url.pathname.endsWith('/deleteWebhook')), 0);
    r.assertPrivate(r.tg.token);
  });
}

test('TG-03 previews use UTF-16 entities, pace multipart sends and void an ambiguous delivery', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.configureSmtp(await r.smtp());
  await r.policy('gated_send');
  await r.ready();
  await r.command('/new recipient@example.test');
  await r.command('/subject Preview fixture');
  await r.command('/body 😀 **visible bold**');
  const bodyStart = r.tg.sent.length;
  const { code } = await r.propose('/send');
  const first = r.tg.sent.slice(bodyStart);
  assert.ok(first.every(({ previewOff }) => previewOff));
  assert.ok(first.some(({ text, entities }) => entities.some(({ type, offset, length }) => type === 'bold' && text.slice(offset, offset + length) === 'visible bold')));
  await r.command('/cancel');
  await r.command('/body ' + '😀 x '.repeat(790));
  let failed = false;
  r.telegram.host.after = ({ url }, answer) => {
    // Not the rest of the answer to /body.
    if (url.pathname.endsWith('/sendMessage') && !failed && r.rows("SELECT id FROM chat_confirmations WHERE state='preparing'").length) {
      failed = true;
      return 'cut';
    }
    return answer;
  };
  const before = r.tg.sent.length;
  r.tg.say('/send');
  await until('ambiguous preview marked as not shown', () => r.rows("SELECT id FROM chat_confirmations WHERE reason='not_shown'").length, r.tick);
  assert.ok(r.tg.sent.slice(before).every(({ text }) => text.length <= 3_800 && !CODE_LINE.test(text)));
  await r.command(`/confirm ${code}`, (text) => text.includes(CHAT_TEXT.nothingWaiting));
  assert.deepEqual(r.rows('SELECT id FROM operations'), []);
  r.assertPrivate(r.tg.token);
});

test('TG-03 Telegram retry_after delays the same outbound reply and does not expose token-bearing errors', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready();
  const isSend = ({ url }: { url: URL }) => url.pathname.endsWith('/sendMessage');
  let refused = false;
  r.telegram.host.intercept = (request) => {
    if (isSend(request) && !refused) {
      refused = true;
      return refusal(429, `Too many requests at ${request.url.href}`, { retry_after: 18 });
    }
  };
  r.say('/help');
  const first = await until('rate-limited send', () => r.telegram.host.requests.find(isSend));
  await r.clock.advance(10_000);
  assert.equal(r.telegram.host.count(isSend), 1);
  await until('retry of help reply', () => r.tg.sent.length, r.tick);
  const attempts = r.telegram.host.requests.filter(isSend);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1]!.at - first.at >= 18_000);
  assert.equal(JSON.parse(attempts[0]!.body).text, JSON.parse(attempts[1]!.body).text);
  assert.equal(r.tg.sent.length, 1);
  r.assertPrivate(r.tg.token);
});

test('TG-02 a second poller and an existing webhook both report conflict without changing the webhook', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  r.tg.webhook = 'https://example.test/fixture-hook';
  const engine = await r.open();
  await engine.start();
  await until('webhook conflict', () => r.chats.list()[0]?.state === 'conflict');
  assert.equal(r.tg.webhook, 'https://example.test/fixture-hook');
  r.tg.webhook = '';
  r.tg.taken = true;
  const initial = r.tg.polls.length;
  await r.clock.advance(5 * 60_000);
  await until('poll after the conflict window', () => r.tg.polls.length > initial, r.tick);
  await until('second-poller conflict', () => r.chats.list()[0]?.state === 'conflict');
  assert.deepEqual(r.rows('SELECT id FROM chat_inbox'), []);
  assert.equal(r.telegram.host.count(({ url }) => url.pathname.endsWith('/deleteWebhook')), 0);
});

test('TG-03 a burst in one group obeys both the per-chat interval and the per-minute group cap', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.ready({ chatIds: ['-100'] });
  for (let i = 0; i < 10; i += 1) r.tg.say('/help', { chat: -100 });
  await until('first ten group responses', () => r.tg.sent.length === 10, () => r.clock.advance(2_000));
  for (let i = 0; i < 11; i += 1) r.tg.say('/help', { chat: -100 });
  await until('all group responses delivered', () => r.tg.sent.length === 21, () => r.clock.advance(2_000));
  const sent = r.tg.sent.map(({ at }) => at);
  for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i]! - sent[i - 1]! >= 1_000, 'per-chat interval');
  assert.ok(sent[20]! - sent[0]! >= 60_000, 'rolling group minute cap');
});
