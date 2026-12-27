import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { payloadHash } from '../../src/approval/hash.ts';
import { BARE_CODE, CHAT_COMMANDS, CHAT_EXTERNAL_IDS, CHAT_TEXT, CODE_LINE, CONFIRM_WITH_CODE } from '../../src/domain/contracts/chat-names.ts';
import { chatSecretSchemas, chatStepSchema } from '../../src/domain/contracts/chat-schemas.ts';
import { CLI_USAGE } from '../../src/domain/contracts/cli.ts';
import { ruleActionSchema } from '../../src/domain/contracts/schemas.ts';
import { matchChatRequest } from '../../src/domain/contracts/vendor-requests.ts';
import { MIGRATIONS } from '../../src/storage/migrations/index.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { selfSignedCert } from './certs.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram } from './fake-telegram.ts';
import { FakeFeishu, FEISHU_APP } from './fake-feishu.ts';
import { readFrame, writeFrame } from './feishu-frames.ts';
import { FakeImapServer } from './fake-imap.ts';
import { FakeSmtpServer } from './fake-smtp.ts';
import { FakeClock, MemoryCredentialStore } from './fakes.ts';
import { createPhase4Home, PHASE4 } from './phase4-home.ts';
import { ScriptedModel } from './scripted-model.ts';
import { tempDir } from './system.ts';
import { VendorNet } from './vendor-net.ts';
import { WebSocketServer } from './websocket-server.ts';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const never = new AbortController().signal;
const request = (url: string, method: 'GET' | 'POST', body?: object, headers = {}) => ({ url, method, headers, maxResponseBytes: 1e6, direct: false, ...(body ? { body: JSON.stringify(body) } : {}) });

test('FIXTURE-25 the fake Telegram keeps updates until an offset confirms them, waits, and refuses what Telegram refuses', async (t) => {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const telegram = await FakeTelegram.start(net, clock);
  const bot = telegram.add();
  const call = async (method: string, body: object = {}) => {
    const { status, body: text } = await net.transport(request(`https://api.telegram.org/bot${CHAT_TELEGRAM_TOKEN}/${method}`, 'POST', body), never);
    return { status, ...JSON.parse(text) } as { status: number; result: any; description?: string };
  };
  assert.equal((await call('getMe')).result.id, 987654321);
  bot.say('one'); bot.say('two');
  const first = await call('getUpdates', { timeout: 50 });
  assert.deepEqual(first.result.map((u: any) => [u.update_id, u.message.text, u.message.chat.type]), [[1000, 'one', 'private'], [1001, 'two', 'private']]);
  assert.equal((await call('getUpdates')).result.length, 2, 'not confirmed');
  assert.equal((await call('getUpdates', { offset: 1001 })).result.length, 1);
  const waiting = call('getUpdates', { offset: 1002, timeout: 50 });
  while (bot.polls.length < 4) await new Promise((resolve) => setImmediate(resolve));
  bot.say('three', { chat: -100 });
  assert.deepEqual((await waiting).result.map((u: any) => u.message.chat), [{ id: -100, type: 'supergroup' }]);
  const empty = call('getUpdates', { offset: 1003, timeout: 50 });
  while (bot.polls.length < 5) await new Promise((resolve) => setImmediate(resolve));
  await clock.advance(50_000);
  assert.deepEqual((await empty).result, []);

  const entity = (type: string, offset: number, length: number) => ({ type, offset, length });
  const statuses = [];
  for (const body of [{ text: 'a😀b', entities: [entity('code', 1, 2)] }, { text: 'ab', entities: [entity('bold', 1, 2)] }, { text: 'x'.repeat(4097) }, { text: 'abc', entities: [entity('pre', 0, 3), entity('bold', 1, 1)] }, { text: ' ' }]) statuses.push((await call('sendMessage', { chat_id: 42, ...body })).status);
  assert.deepEqual([statuses, bot.texts()], [[200, 400, 400, 400, 400], ['a😀b']]);
  const id = bot.file(Buffer.from('bytes'), 'documents/file_0.txt');
  const { file_path } = (await call('getFile', { file_id: id })).result;
  assert.equal((await net.transport(request(`https://api.telegram.org/file/bot${CHAT_TELEGRAM_TOKEN}/${file_path}`, 'GET'), never)).body, 'bytes');
  bot.webhook = 'https://example.test/hook';
  assert.equal((await call('getUpdates')).status, 409);
  bot.revoked = true;
  assert.equal((await call('getMe')).status, 401);
});

test('FIXTURE-26 the fake Feishu gives an address once, pushes events in parts, notes answers and sends one message for one uuid', async (t) => {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const feishu = await FakeFeishu.start(net, clock);
  const post = async (path: string, body: object, headers = {}) => JSON.parse((await net.transport(request(`https://open.feishu.cn${path}`, 'POST', body, headers), never)).body);
  assert.equal((await post('/callback/ws/endpoint', { AppID: 'x', AppSecret: 'y' })).code, 514);
  const { URL: url } = (await post('/callback/ws/endpoint', { AppID: FEISHU_APP.app_id, AppSecret: FEISHU_APP.app_secret })).data;
  const socket = await feishu.sockets({ url, maxMessageBytes: 1e6 }, never);
  await assert.rejects(feishu.sockets({ url, maxMessageBytes: 1e6 }, never), { code: 'network_error' });
  const id = feishu.push(feishu.event({ text: 'hé' }), { parts: 3 });
  const parts = [];
  for (let i = 0; i < 3; i += 1) parts.push(readFrame((await socket.receive())!));
  assert.deepEqual(parts.map(({ headers }) => [headers['sum'], headers['seq']]), [['3', '0'], ['3', '1'], ['3', '2']]);
  const event = JSON.parse(Buffer.concat(parts.map(({ payload }) => payload)).toString('utf8'));
  assert.deepEqual(JSON.parse(event.event.message.content), { text: 'hé' });
  socket.send(writeFrame({ ...parts[2]!, headers: { ...parts[2]!.headers, biz_rt: '3' }, payload: Buffer.from('{"code":200}') }));
  assert.deepEqual(feishu.acks(id).map(({ code }) => code), [200]);
  socket.send(writeFrame({ seq: 0n, log: 0n, service: 7, method: 0, headers: { type: 'ping' }, payload: Buffer.alloc(0) }));
  assert.equal(readFrame((await socket.receive())!).headers['type'], 'pong');
  const ended = socket.receive();
  feishu.link.close();
  assert.equal(await ended, null);

  const { tenant_access_token: token } = await post('/open-apis/auth/v3/tenant_access_token/internal', FEISHU_APP);
  const message = { receive_id: 'oc_private0001', msg_type: 'post', uuid: 'u1', content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: 'a' }, { tag: 'text', text: 'b' }], [{ tag: 'code_block', text: 'c' }]] } }) };
  const send = () => post('/open-apis/im/v1/messages?receive_id_type=chat_id', message, { authorization: `Bearer ${token}` });
  assert.equal((await send()).data.message_id, (await send()).data.message_id);
  assert.deepEqual(feishu.texts(), ['ab\nc']);
  feishu.tokens.clear();
  assert.equal((await send()).code, 99991663);
});

test('FIXTURE-27 the frame codec of the tests writes the bytes that the protocol says', () => {
  const frame = { seq: 300n, log: 2n ** 64n - 1n, service: 1, method: 1, headers: { type: 'event' }, payload: Buffer.from('{}') };
  const bytes = writeFrame(frame);
  assert.equal(bytes.toString('hex'), '08ac0210ffffffffffffffffff01180120012a0d0a04747970651205657665' + '6e7442027b7d');
  assert.deepEqual(readFrame(bytes), frame);
});

test('FIXTURE-28 the scripted model tells the questions apart and the WebSocket server speaks to a client', async (t: TestContext) => {
  const model = await ScriptedModel.start(t);
  model.steps({ step: 'list_mail' });
  const ask = async (system: string) => {
    const answer = await fetch(`${model.url}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'system', content: system }, { role: 'user', content: 'x' }] }) });
    return JSON.parse((await answer.json() as any).choices[0].message.content);
  };
  assert.deepEqual([await ask('You help one user with their email in a chat, one step at a time.\nmore'), (await ask('You sort incoming email for one user. x')).category], [{ step: 'list_mail' }, 'personal']);
  assert.deepEqual(model.questions.map(({ kind }) => kind), ['step', 'triage']);

  const server = await WebSocketServer.start();
  t.after(() => server.stop());
  server.onPeer = (peer) => { peer.onMessage = (data) => { peer.send(data.subarray(0, 70_000), 2, false); peer.send(data.subarray(70_000), 0); }; };
  const socket = new WebSocket(server.url);
  socket.binaryType = 'arraybuffer';
  const large = Buffer.alloc(100_000, 7);
  const answered = new Promise<Uint8Array>((resolve) => { socket.onmessage = ({ data }) => resolve(new Uint8Array(data as ArrayBuffer)); });
  socket.onopen = () => socket.send(large);
  assert.equal(sha256(await answered), sha256(large));
  const closed = new Promise<number>((resolve) => { socket.onclose = ({ code }) => resolve(code); });
  server.peers[0]!.close(1001);
  assert.equal(await closed, 1001);
});

test('FIXTURE-29 a home of Phase 4A comes from the migrations 1 to 4 alone, and what waits in it still works', async (t) => {
  const cert = selfSignedCert();
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const smtp = await FakeSmtpServer.start({ security: 'tls', user: server.user, password: server.password, ...cert });
  t.after(() => smtp.stop());
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const { connect, tables } = createPhase4Home({ home, server, smtp, trustedCertPem: cert.cert, now: clock.now(), credentials });
  const old = connect();
  assert.equal(old.prepare('PRAGMA user_version').get()?.['user_version'], 4);
  assert.deepEqual([old.prepare('PRAGMA foreign_key_check').all(), verifyChain(old).brokenAt, verifyChain(old).uncovered], [[], null, 0]);
  old.close();
  assert.ok(tables['approval_requests']!.length === 3 && tables['approval_requests']!.every((row) => payloadHash(row as any) === row['payload_sha256']));
  const services = createServices({ home, clock, credentials, zone: () => 'UTC' });
  t.after(() => services.close());
  assert.deepEqual(services.instructions.history().map(({ origin }) => origin), ['edit', 'cli']);
  const { state } = await services.approvals.approve(PHASE4.request, async (preview) => preview.payloadSha256.slice(0, 6));
  assert.deepEqual([state, smtp.deliveries.map(({ data }) => sha256(data))], ['done', [PHASE4.requestMimeSha256]]);
  assert.equal(services.audit.verify().ok, true);
});

test('FIXTURE-30 the frozen forms of codes, steps, ids and requests take what they should and nothing else', () => {
  assert.deepEqual(['a1b2c3', 'facade', 'A1B2C3', 'a1b2c', 'a1b2c3 ', 'yes a1b2c3'].map((text) => BARE_CODE.test(text)), [true, true, true, false, false, false]);
  assert.deepEqual(['confirm a1b2c3', '/confirm a1b2c3', '/confirm@my_bot A1B2C3', '/confirm@my_bot', 'please confirm a1b2c3', 'confirm: a1b2c3'].map((text) => CONFIRM_WITH_CODE.exec(text)?.slice(1) ?? null),
    [[undefined, 'a1b2c3'], [undefined, 'a1b2c3'], ['my_bot', 'A1B2C3'], null, null, null]);
  for (const chat of ['private', 'group'] as const) assert.equal(CODE_LINE.exec(`Preview\n${CHAT_TEXT.codeLine('0a1b2c', chat)}`)?.[1], '0a1b2c');
  assert.ok(new Set(CHAT_COMMANDS).size === CHAT_COMMANDS.length);
  const isStep = (step: object) => chatStepSchema.safeParse(step).success;
  assert.deepEqual([
    isStep({ step: 'propose', proposal: { action: 'archive', mail: ['m1', 'm2'] } }), isStep({ step: 'propose', proposal: { action: 'quarantine', mail: 'm1' } }), isStep({ step: 'confirm', code: 'a1b2c3' }),
    isStep({ step: 'propose', proposal: { action: 'delete', mail: ['m1', 'm2'] } }), isStep({ step: 'propose', proposal: { action: 'archive', mail: Array.from({ length: 11 }, (_, i) => `m${i + 1}`) } }),
    isStep({ step: 'edit_instructions', text: 'x' }), isStep({ step: 'revise_draft' }), isStep({ step: 'attach', upload: 1, original: 'all' }), isStep({ step: 'show_mail', mail: '12' }),
  ], [true, false, false, false, false, false, false, false, false]);
  const isAction = (action: object) => ruleActionSchema.safeParse(action).success;
  assert.deepEqual([isAction({ move_to: 'Work' }), isAction({ move_to: 'Work', apply_label: 'x' }), isAction({ move_to: 'Work', archive: true }), isAction({ archive: true, quarantine: true })], [true, true, false, true]);
  assert.ok(chatSecretSchemas.telegram.safeParse({ token: CHAT_TELEGRAM_TOKEN }).success && chatSecretSchemas.feishu.safeParse(FEISHU_APP).success);
  assert.deepEqual([CHAT_EXTERNAL_IDS.telegram.user.test('-1'), CHAT_EXTERNAL_IDS.telegram.chat.test('-100123'), CHAT_EXTERNAL_IDS.feishu.chat.test('ou_1')], [false, true, false]);
  const api = 'https://api.telegram.org';
  const lark = 'https://open.larksuite.com/open-apis';
  for (const [method, url, kind] of [
    ['POST', `${api}/bot${CHAT_TELEGRAM_TOKEN}/getUpdates`, 'telegram.getUpdates'], ['GET', `${api}/bot${CHAT_TELEGRAM_TOKEN}/getUpdates`, null], ['POST', `${api}/bot${CHAT_TELEGRAM_TOKEN}/deleteWebhook`, null],
    ['GET', `${api}/file/bot${CHAT_TELEGRAM_TOKEN}/photos/a_1.jpg`, 'telegram.file'], ['GET', `${api}/file/bot${CHAT_TELEGRAM_TOKEN}/a..b`, null], ['GET', `${api}/file/bot${CHAT_TELEGRAM_TOKEN}/a%2Fb`, null],
    ['POST', `${lark}/im/v1/messages?receive_id_type=chat_id`, 'feishu.send'], ['POST', `${lark}/im/v1/messages?receive_id_type=email`, null], ['GET', `${lark}/im/v1/messages/om_1/resources/file_1?type=image`, 'feishu.resource'],
    ['GET', `${lark}/im/v1/messages`, null], ['POST', 'https://open.feishu.cn.example.test/callback/ws/endpoint', null], ['POST', 'https://open.feishu.cn/callback/ws/endpoint', 'feishu.endpoint'],
  ] as const) assert.equal(matchChatRequest(method, url), kind, `${method} ${url}`);
  assert.match(CLI_USAGE, /^mail move <message-id> <folder>$/m);
  assert.deepEqual(MIGRATIONS.map(({ version }) => version), [1, 2, 3, 4, 5]);
});
