import assert from 'node:assert/strict';
import test from 'node:test';
import { FEISHU_APP } from '../support/fake-feishu.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';

for (const [code, state] of [[403, 'auth_failed'], [514, 'auth_failed'], [1_000_040_350, 'conflict'], [1, 'backoff'], [1_000_040_343, 'backoff']] as const) {
  test(`FS-02 endpoint code ${code} becomes ${state}`, chatTimeout, async (t) => {
    const r = await chatRig(t, 'feishu');
    await r.add();
    r.chats.enable(botId);
    r.fs.endpoint.code = code;
    const engine = await r.open();
    await engine.start();
    await until(state, () => r.chats.list()[0]?.state === state);
    assert.deepEqual(r.fs.links, []);
    r.assertPrivate(FEISHU_APP.app_secret);
  });
}

test('FS-02 reject foreign socket hosts, then ping and reconnect beyond the vendor retry count', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.add();
  r.chats.enable(botId);
  const defaultAddress = r.fs.socketAddress;
  const secretAddress = 'wss://socket.feishu.cn.example.test/ws?ticket=private-fixture-ticket';
  r.fs.socketAddress = () => secretAddress;
  const engine = await r.open();
  await engine.start();
  await until('rejected foreign endpoint', () => r.chats.list()[0]?.state === 'backoff');
  assert.deepEqual(r.fs.links, []);
  r.fs.socketAddress = defaultAddress;
  r.fs.endpoint.config = { PingInterval: 10, ReconnectCount: 1, ReconnectInterval: 1, ReconnectNonce: 0 };
  await until('valid replacement socket', () => r.fs.links.length, r.tick);
  const link = r.fs.link;
  await until('control ping', () => link.frames.some((part) => part.headers['type'] === 'ping'), r.tick);
  for (let i = 1; i <= 3; i += 1) {
    r.fs.link.close();
    await until(`socket reconnect ${i}`, () => r.fs.links.length > i, () => r.clock.advance(5_000));
  }
  r.assertPrivate(secretAddress, FEISHU_APP.app_secret);
});

test('FS-03 out-of-order parts are completed before ACK and repeated message IDs run once', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  const event = r.fs.event({ text: '/help' });
  const { id, frames } = r.fs.frames(event.body, { parts: 3 });
  const started = performance.now();
  const link = r.fs.link;
  const original = link.onFrame;
  const storedAtAck: number[] = [];
  link.onFrame = (frame) => {
    if (frame.headers['message_id'] === id) {
      storedAtAck.push(r.rows('SELECT id FROM chat_inbox WHERE external_key=?', event.message_id).length);
    }
    original(frame);
  };
  r.fs.link.push(frames[2]!);
  r.fs.link.push(frames[0]!);
  assert.deepEqual(r.fs.acks(id), []);
  r.fs.link.push(frames[1]!);
  const ack = await until('first event ACK', () => r.fs.acks(id)[0]);
  assert.equal(ack.code, 200);
  assert.ok(performance.now() - started < 3_000);
  assert.deepEqual(storedAtAck, [1]);
  assert.equal(r.rows('SELECT id FROM chat_inbox WHERE external_key=?', event.message_id).length, 1);
  const repeated = structuredClone(event);
  repeated.body.header = { ...repeated.body.header as object, event_id: 'different-event-fixture' };
  const second = r.fs.push(repeated);
  await until('duplicate ACK', () => r.fs.acks(second)[0]?.code === 200);
  await until('one help response', () => r.texts().some((text) => text.includes('/help')), r.tick);
  assert.equal(r.rows('SELECT id FROM chat_inbox').length, 1);
  for (const ignored of [r.fs.push(r.fs.event({ appId: 'cli_other', text: '/help' })), r.fs.push(event, { type: 'card' })]) {
    await until('ignored event ACK', () => r.fs.acks(ignored)[0]?.code === 200);
  }
  assert.equal(r.rows('SELECT id FROM chat_inbox').length, 1);
});

for (const checkpoint of ['chat.received', 'chat.stored'] as const) {
  test(`FS-03 a replay after ${checkpoint} produces one inbox key and one preview`, chatTimeout, async (t) => {
    const r = await chatRig(t, 'feishu');
    await r.add();
    r.chats.enable(botId);
    let hit = false;
    const engine = await r.start({ checkpoint(name) {
      if (name === checkpoint && !hit) {
        hit = true;
        throw new Error('fixture interruption');
      }
    } });
    const event = r.fs.event({ text: '/remember Replay fixture' });
    r.fs.push(event);
    await until(checkpoint, () => hit, r.tick);
    await engine.stop();
    await r.start();
    const replay = r.fs.push(event);
    await until('successful replay acknowledgment', () => r.fs.acks(replay)[0]?.code === 200);
    await until('recovered preview', () => r.audit('confirmation.shown').length, r.tick);
    assert.equal(r.rows('SELECT id FROM chat_inbox WHERE external_key=?', event.message_id).length, 1);
    assert.equal(r.audit('confirmation.shown').length, 1);
  });
}

test('FS-04 post sends are idempotent after token invalidation and an ambiguous response', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  await r.command('/help');
  const tokens = r.fs.host.count(({ url }) => url.pathname.includes('tenant_access_token'));
  r.fs.tokens.clear();
  let cut = false;
  r.fs.host.after = ({ url }, answer) => {
    if (url.pathname === '/open-apis/im/v1/messages' && r.fs.sent.length === 2 && !cut) {
      cut = true;
      return 'cut';
    }
    return answer;
  };
  r.fs.say('/help');
  const sends = () => r.fs.host.requests.filter(({ url }) => url.pathname === '/open-apis/im/v1/messages');
  await until('retry of the post the vendor already accepted', () => cut && sends().length >= 4, r.tick);
  const last = sends().slice(-2).map(({ body }) => JSON.parse(body));
  assert.equal(last[0].uuid, last[1].uuid);
  assert.equal(last[1].msg_type, 'post');
  assert.equal(r.fs.sent.length, 2);
  assert.ok(r.fs.host.count(({ url }) => url.pathname.includes('tenant_access_token')) > tokens);
  r.assertPrivate(FEISHU_APP.app_secret, ...r.fs.tokens.keys());
});

test('FS-02 pong changes the ping interval and silence reconnects the socket', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  r.fs.endpoint.config.PingInterval = 10;
  await r.ready();
  const link = r.fs.link;
  link.nextConfig = { ...r.fs.endpoint.config, PingInterval: 30 };
  const pings = () => link.frames.filter(({ method, headers }) => method === 0 && headers.type === 'ping').length;
  await until('first ping', () => pings(), r.tick);
  const count = pings();
  await r.clock.advance(15_000);
  assert.equal(pings(), count);
  await until('ping under the new interval', () => pings() > count, r.tick);
  link.answersPings = false;
  await until('replacement after an idle socket', () => r.fs.links.length > 1, async () => { await r.clock.advance(5_000); });
  assert.ok(link.closed);
});

test('FS-03 an incomplete multipart event and a malformed frame get no success acknowledgment', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  const event = r.fs.event({ text: '/remember Incomplete event' });
  const incomplete = r.fs.frames(event.body, { parts: 3 });
  r.fs.link.push(incomplete.frames[0]!);
  r.fs.link.push(Buffer.from([0x08, 0x80]));
  await r.clock.advance(31_000);
  r.fs.link.push(incomplete.frames[2]!);
  const complete = r.fs.push(r.fs.event({ text: '/help' }));
  await until('valid event after malformed data', () => r.fs.acks(complete)[0]?.code === 200);
  assert.ok(r.fs.acks(incomplete.id).every(({ code }) => code !== 200));
  assert.deepEqual(r.rows('SELECT id FROM chat_inbox WHERE external_key=?', event.message_id), []);
  assert.deepEqual(r.audit('confirmation.shown'), []);
});

test('FS-04 file and image use resources with their matching download type', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  for (const type of ['file', 'image'] as const) {
    const key = type === 'file' ? 'file_fixture' : 'img_fixture';
    const event = r.fs.event({ type, content: type === 'file' ? { file_key: key, file_name: 'resource.txt' } : { image_key: key } });
    r.fs.resource(event.message_id, key, Buffer.from(`fixture ${type}`), type);
    r.fs.push(event);
    await until(`${type} resource fetched`, () => r.fs.host.requests.some(({ url, method }) =>
      method === 'GET' && url.pathname.endsWith(`/${event.message_id}/resources/${key}`) && url.searchParams.get('type') === type), r.tick);
  }
  await until('both uploaded resources staged', () => r.rows('SELECT id FROM chat_files').length === 2, r.tick);
});

test('FS-03 interleaved event parts are isolated by their frame ID and oversized events never succeed', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  const first = r.fs.event({ text: '/help' });
  const second = r.fs.event({ text: '/status' });
  const a = r.fs.frames(first.body, { parts: 2 });
  const b = r.fs.frames(second.body, { parts: 2 });
  for (const frame of [a.frames[0], b.frames[1], a.frames[1], b.frames[0]]) r.fs.link.push(frame!);
  await until('both independent multipart acknowledgments', () => [a.id, b.id].every((id) => r.fs.acks(id).some(({ code }) => code === 200)), r.tick);
  assert.deepEqual(r.rows('SELECT external_key FROM chat_inbox ORDER BY external_key').map(({ external_key }) => external_key),
    [first.message_id, second.message_id].sort());
  const tooMany = r.fs.push(r.fs.event({ text: '/help' }), { parts: 17 });
  const tooLarge = r.fs.frames('x'.repeat(4 * 1024 * 1024 + 1), { parts: 8 });
  for (const frame of tooLarge.frames) r.fs.link.push(frame);
  const barrier = r.fs.push(r.fs.event({ text: '/help' }));
  await until('subsequent valid frame processed', () => r.fs.acks(barrier).some(({ code }) => code === 200), r.tick);
  for (const id of [tooMany, tooLarge.id]) assert.ok(!r.fs.acks(id).some(({ code }) => code === 200));
});

test('FS-03 the injected acknowledgment deadline produces a retryable 500', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  const latch = Promise.withResolvers<void>();
  await r.ready({}, { timings: { chatEventAnswerMs: 125 }, checkpoint(name) {
    if (name === 'chat.received') return latch.promise;
  } });
  const event = r.fs.event({ text: '/help' });
  const id = r.fs.push(event);
  try {
    await until('event rejection after the injected deadline', () => r.fs.acks(id).some(({ code }) => code === 500), r.tick);
    assert.ok(!r.fs.acks(id).some(({ code }) => code === 200));
  } finally {
    latch.resolve();
  }
});

test('FS-04 refreshes a still-valid token in its renewal window before making the post', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.ready();
  await r.command('/help');
  const tokenRequests = () => r.fs.host.requests.filter(({ url }) => url.pathname.includes('tenant_access_token'));
  const original = tokenRequests().at(-1)!;
  const sends = r.fs.host.count(({ url }) => url.pathname === '/open-apis/im/v1/messages');
  const expires = original.at + 2 * 60 * 60_000;
  await r.clock.jump(expires - 5 * 60_000 - r.clock.now().getTime());
  await until('Feishu available after fake sleep', () => r.fs.links.some((link) => !link.closed), r.tick);
  await r.command('/help');
  const renewal = tokenRequests().at(-1)!;
  assert.ok(renewal.at > original.at && renewal.at < expires);
  assert.equal(r.fs.host.count(({ url }) => url.pathname === '/open-apis/im/v1/messages'), sends + 1);
  for (const { body } of r.fs.host.requests.filter(({ url }) => url.pathname === '/open-apis/im/v1/messages')) {
    const { content, msg_type } = JSON.parse(body);
    assert.equal(msg_type, 'post');
    assert.ok(Buffer.byteLength(content) <= 25 * 1024);
  }
});

test('FS-02 keeps reconnecting after repeated endpoint failures and reopens an otherwise healthy socket on wake', chatTimeout, async (t) => {
  const r = await chatRig(t, 'feishu');
  await r.add();
  r.chats.enable(botId);
  r.fs.endpoint.code = 1;
  r.fs.endpoint.config.ReconnectCount = 1;
  const isEndpoint = ({ url }: { url: URL }) => url.pathname === '/callback/ws/endpoint';
  const engine = await r.open();
  await engine.start();
  const attempts = () => r.fs.host.requests.filter(isEndpoint);
  await until('first endpoint failure', () => attempts().length >= 1);
  for (let n = 2; n <= 6; n += 1) {
    await until(`endpoint attempt ${n}`, () => attempts().length >= n, () => r.clock.advance(5_000));
  }
  const gaps = attempts().slice(1).map(({ at }, i) => at - attempts()[i]!.at);
  assert.ok(gaps.every((gap) => gap > 0 && gap <= 305_000));
  assert.ok(gaps.at(-1)! >= gaps[0]!);
  r.fs.endpoint.code = 0;
  await until('connection recovers after repeated failures', () => r.fs.links.length, () => r.clock.advance(10_000));
  const old = r.fs.link;
  await r.clock.jump(180_000);
  await until('new connection after wake', () => old.closed && r.fs.links.length > 1, () => r.clock.advance(5_000));
});
