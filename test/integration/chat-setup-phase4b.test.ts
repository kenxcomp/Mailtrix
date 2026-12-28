import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_TEXT } from '../../src/domain/contracts/chat-names.ts';
import { CHAT_RESULT_SCHEMAS } from '../../src/domain/contracts/chat-schemas.ts';
import { CHAT_TELEGRAM_TOKEN } from '../support/fake-telegram.ts';
import { runCli } from '../support/system.ts';
import { botId, chatRig, chatTimeout, until } from './chat-harness.ts';
import { isolatedEnv, writeMcp } from './write-mcp-harness.ts';

/** A secret of an app is stored in parts, each under the reference and a number. */
const storedIn = (r: Awaited<ReturnType<typeof chatRig>>) => (ref: string): string => [...r.credentials.items].filter(([key]) => key === ref || key.startsWith(`${ref}-`)).map(([, value]) => value).join('');

test('CHAT-01 disabled setup, duplicate identity, access management and credential removal', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add({ userIds: [], chatIds: [] });
  assert.deepEqual(r.chats.list().map(({ id, enabled, state }) => ({ id, enabled, state })), [{ id: botId, enabled: false, state: 'off' }]);
  await assert.rejects(r.add({ id: 'duplicate' }), { code: 'conflict' });
  assert.throws(() => r.chats.enable(botId), { code: 'invalid_input' });
  assert.throws(() => r.chats.allow(botId, { userIds: ['-1'] }), { code: 'invalid_input' });
  assert.throws(() => r.chats.revoke(botId, { userIds: ['42'] }), { code: 'not_found' });
  r.chats.allow(botId, { userIds: ['42'], chatIds: ['-100'] });
  r.chats.allow(botId, { userIds: ['42'] });
  r.chats.set(botId, { content: 'metadata' });
  assert.deepEqual(r.chats.enable(botId).groups, ['-100']);
  assert.deepEqual(r.chats.list().map(({ enabled, userIds, content }) => [enabled, userIds, content]), [[true, ['42'], 'metadata']]);
  r.chats.revoke(botId, { chatIds: ['-100'] });
  r.chats.disable(botId);
  assert.equal(r.chats.list()[0]?.enabled, false);
  const ref = String(r.rows('SELECT credential_ref FROM chat_bots')[0]?.credential_ref);
  const stored = storedIn(r);
  assert.ok(stored(ref).includes(CHAT_TELEGRAM_TOKEN));
  r.assertPrivate(CHAT_TELEGRAM_TOKEN);
  await r.chats.remove(botId);
  assert.deepEqual(r.chats.list(), []);
  assert.equal(stored(ref), '');
});

test('CHAT-01 a channel and its copied bot have independent credentials in both removal orders', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const addChannel = () => r.services.channels.add({ id: 'notify', kind: 'telegram', chatId: '42', content: 'minimal', accountIds: ['primary'] }, { token: CHAT_TELEGRAM_TOKEN });
  const copyBot = () => r.chats.add({ id: botId, kind: 'telegram', content: 'full', accountIds: ['primary'], userIds: ['42'], chatIds: ['42'] }, { channelId: 'notify' });
  await addChannel();
  await copyBot();
  const ref = String(r.rows('SELECT credential_ref FROM chat_bots')[0]?.credential_ref);
  const stored = storedIn(r);
  const channelRef = String(r.rows("SELECT credential_ref FROM notifier_channels WHERE id='notify'")[0]?.credential_ref);
  assert.notEqual(ref, channelRef);
  await r.services.channels.remove('notify');
  await r.chats.test(botId);
  await addChannel();
  const replacement = String(r.rows("SELECT credential_ref FROM notifier_channels WHERE id='notify'")[0]?.credential_ref);
  await r.chats.remove(botId);
  assert.equal(stored(ref), '');
  assert.ok(stored(replacement).includes(CHAT_TELEGRAM_TOKEN));
});

test('CHAT-02 discover records strangers without answering and test sends only when asked', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add({ userIds: [], chatIds: [] });
  assert.deepEqual((await r.chats.test(botId)).sentTo, []);
  assert.equal(r.telegram.host.count(({ url }) => url.pathname.endsWith('/getWebhookInfo')), 1);
  r.chats.enable(botId, { discover: true });
  await r.start();
  r.tg.say('discovery fixture', { from: 89, chat: -200 });
  const sender = await until('discovered user and chat', () => r.chats.senders(botId)[0], r.tick);
  assert.deepEqual([sender.userId, sender.chatId, sender.chatType, sender.count], ['89', '-200', 'group', 1]);
  assert.deepEqual(r.tg.sent, []);
  r.chats.disable(botId);
  r.chats.allow(botId, { chatIds: ['-200'] });
  assert.deepEqual((await r.chats.test(botId, { send: true })).sentTo, ['-200']);
  assert.deepEqual(r.tg.texts(-200), [CHAT_TEXT.test]);
});

test('CHAT-03 only daemon start polls and live configuration can stop and restart it', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add();
  r.chats.enable(botId);
  await r.run();
  const env = isolatedEnv(r.home);
  assert.equal((await runCli(env, ['chat', 'list', '--json'])).code, 0);
  const mcp = await writeMcp(t, r.home, ['primary']);
  const tools = await mcp.client.listTools();
  assert.ok(tools.tools.every(({ name }) => !name.includes('chat')));
  assert.deepEqual(r.tg.polls, []);
  r.chats.disable(botId);
  const engine = await r.open();
  await engine.start();
  r.chats.enable(botId);
  await until('enabled bot polling on reload', () => r.tg.polls.length, r.tick);
  r.chats.disable(botId);
  await r.clock.advance(5_000);
  await r.clock.advance(50_000);
  const polls = r.tg.polls.length;
  await r.clock.advance(50_000);
  assert.equal(r.tg.polls.length, polls);
  const started = performance.now();
  await engine.stop();
  assert.ok(performance.now() - started < 2_000, 'daemon shutdown exceeded the configured budget');
});

test('CLI-07 usage, JSON shapes and exit codes for chat and mail administration', chatTimeout, async (t) => {
  const r = await chatRig(t);
  const source = await r.receive({ subject: 'CLI category target' });
  const env = isolatedEnv(r.home);
  const help = await runCli(env, ['--help']);
  for (const command of ['chat add', 'chat list', 'chat set', 'senders <id>', 'test <id> [--send]', 'chat allow', 'chat revoke', 'enable <id> [--discover]', 'disable <id>', 'remove <id>', 'mail category', 'mail move']) {
    assert.ok(help.stdout.includes(command), command);
  }
  const list = await runCli(env, ['chat', 'list', '--json']);
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(CHAT_RESULT_SCHEMAS['chat list'].parse(JSON.parse(list.stdout)).bots, []);
  assert.equal((await runCli(env, ['chat', 'add', '--json'])).code, 2);
  assert.equal((await runCli(env, ['mail', 'category', source.id, 'work', '--json'])).code, 0);
  assert.equal(r.rows('SELECT user_category FROM triage_results WHERE message_id=?', source.id)[0]?.user_category, 'work');
  assert.equal((await runCli(env, ['mail', 'category', source.id, 'reset', '--json'])).code, 0);
  assert.equal(r.rows('SELECT user_category FROM triage_results WHERE message_id=?', source.id)[0]?.user_category, null);
});

test('CHAT-02 doctor reports every persisted bot state offline', chatTimeout, async (t) => {
  const { CHAT_BOT_STATES } = await import('../../src/domain/contracts/chat-names.ts');
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  await r.add({ chatIds: ['-100'] });
  r.chats.enable(botId);
  const env = isolatedEnv(r.home);
  using db = sql(r.home);
  const requestCount = r.net.sent.length;
  for (const state of CHAT_BOT_STATES) {
    db.prepare('UPDATE chat_bots SET state=?, last_ok_at=? WHERE id=?').run(state, r.clock.now().getTime(), botId);
    const result = await runCli(env, ['doctor', '--json'], { timeoutMs: 30_000 });
    const { checks } = JSON.parse(result.stdout) as { checks: { name: string; detail: string }[] };
    // Not the check of the keychain, which has no item for the process of the CLI here.
    const bot = checks.find(({ name }) => name.includes(botId));
    assert.ok(bot, `doctor omitted the bot in state ${state}`);
    const summary = `${bot.name} ${bot.detail}`.toLowerCase().replaceAll(/[^a-z]+/g, ' ');
    assert.ok(summary.includes('telegram') && summary.includes('full'), summary);
    if (!['off', 'starting', 'ok'].includes(state)) assert.ok(summary.includes(state.replaceAll('_', ' ')), summary);
  }
  assert.equal(r.net.sent.length, requestCount);
});

test('CHAT-03 a blocked chat turn does not delay account sync or a second bot', chatTimeout, async (t) => {
  const { FEISHU_APP } = await import('../support/fake-feishu.ts');
  const { mail } = await import('../support/mail.ts');
  const { Secret } = await import('../../src/domain/secret.ts');
  const { localModel } = await import('./chat-harness.ts');
  const { mailboxServer } = await import('./harness.ts');
  const r = await chatRig(t);
  const secondary = await mailboxServer(t);
  const account = { ...r.account, id: 'secondary', address: 'secondary@example.test', host: secondary.server.host,
    port: secondary.server.port, username: secondary.server.user, trustedCertPem: secondary.cert.cert };
  await r.services.accounts.add(account, new Secret(secondary.server.password));
  r.services.rules.add({ name: 'Independent alert fixture', match: { account_id: 'secondary', subject_contains: 'Independent sync fixture' }, action: { severity: 'urgent' } });
  const model = await localModel(t, r);
  model.steps('hang');
  await r.add();
  await r.chats.add({ id: 'secondary-chat', kind: 'feishu', content: 'metadata', accountIds: ['secondary'],
    userIds: ['ou_user0000000001'], chatIds: ['oc_private0001'] }, FEISHU_APP);
  r.chats.enable(botId);
  r.chats.enable('secondary-chat');
  await r.start({ timings: { llmTimeoutMs: 10_000, shutdownMs: 250 } });
  await until('second bot connected', () => r.fs.links.some((link) => !link.closed), r.tick);
  r.tg.say('Keep this model turn waiting');
  await until('first bot blocked in model', () => model.asked('step').length, r.tick);
  r.fs.say('/help');
  secondary.server.inbox.append(mail({ to: account.address, subject: 'Independent sync fixture' }), { internalDate: r.clock.now() });
  await until('other bot answers while first waits', () => r.fs.texts().some((text) => text.includes('/help')), r.tick);
  await until('other account syncs while first waits', () => r.rows("SELECT id FROM messages WHERE account_id='secondary' AND subject='Independent sync fixture'").length,
    () => r.clock.advance(5_000));
  await until('independent alert reaches the notifier', () => r.notifier.delivered.some((notice) => JSON.stringify(notice).includes('Independent sync fixture')), r.tick);
  assert.equal(r.rows("SELECT id FROM chat_inbox WHERE bot_id=? AND state='running'", botId).length, 1);
});

test('CHAT-01 bot, allowlist and credential limits plus the configured Lark host', chatTimeout, async (t) => {
  const { FakeFeishu, FEISHU_APP } = await import('../support/fake-feishu.ts');
  const r = await chatRig(t);
  await r.add();
  const userIds = Array.from({ length: 21 }, (_, i) => String(i + 100));
  const chatIds = userIds.map((id) => '-' + id);
  assert.throws(() => r.chats.allow(botId, { userIds }), { code: 'invalid_input' });
  assert.throws(() => r.chats.allow(botId, { chatIds }), { code: 'invalid_input' });
  const input = { id: 'lark-fixture', kind: 'feishu', host: 'larksuite.com', content: 'metadata', accountIds: ['primary'] } as const;
  const lark = await FakeFeishu.start(r.net, r.clock, 'larksuite.com');
  for (const bad of [{ userIds: ['42'] }, { chatIds: ['-100'] }]) {
    await assert.rejects(r.chats.add({ ...input, accountIds: ['primary'], ...bad }, FEISHU_APP), { code: 'invalid_input' });
  }
  await assert.rejects(r.chats.add({ ...input, accountIds: ['primary'] }, { ...FEISHU_APP, app_secret: '' }), { code: 'invalid_input' });
  await assert.rejects(r.chats.add({ ...input, accountIds: ['primary'] }, { ...FEISHU_APP, app_secret: 'invalidFixtureSecret' }));
  await r.chats.add({ ...input, accountIds: ['primary'] }, FEISHU_APP);
  assert.equal(r.chats.list().find(({ id }) => id === input.id)?.host, 'larksuite.com');
  assert.ok(lark.host.requests.some(({ url }) => url.hostname === 'open.larksuite.com'));
  for (let i = 1; i <= 4; i += 1) {
    const token = `${987654400 + i}:chat-bot-fixture-extra`;
    r.telegram.add(token);
    const addition = r.chats.add({ id: `fixture-${i}`, kind: 'telegram', content: 'metadata', accountIds: ['primary'] }, { token });
    if (i <= 3) await addition;
    else await assert.rejects(addition);
  }
  assert.equal(r.chats.list().length, 5);
  await r.services.accounts.add({ ...r.account, id: 'secondary', address: 'secondary@example.test' }, r.password);
  r.chats.set(botId, { accountIds: ['secondary', 'primary'] });
  assert.deepEqual(r.chats.list().find(({ id }) => id === botId)?.accountIds, ['secondary', 'primary']);
  r.assertPrivate(FEISHU_APP.app_secret, CHAT_TELEGRAM_TOKEN);
});

test('CHAT-02 denied senders are bounded to the newest twenty and exposed in the CLI JSON schema', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.add({ userIds: [], chatIds: [] });
  r.chats.enable(botId, { discover: true });
  await r.start();
  for (let i = 1; i <= 21; i += 1) {
    r.tg.say('Discovery fixture', { from: 100 + i, chat: -100 });
    const offset = r.tg.nextUpdate;
    await until('discovery poll acknowledged', () => r.tg.polls.some((poll) => (poll.offset ?? 0) >= offset), r.tick);
    await r.tick();
  }
  const result = await runCli(isolatedEnv(r.home), ['chat', 'senders', botId, '--json'], { timeoutMs: 30_000 });
  assert.equal(result.code, 0, result.stderr);
  const { senders } = CHAT_RESULT_SCHEMAS['chat senders'].parse(JSON.parse(result.stdout));
  assert.deepEqual(senders.map(({ user_id }) => user_id), Array.from({ length: 20 }, (_, i) => String(121 - i)));
  assert.equal(r.tg.sent.length, 0);
});

test('CHAT-03 changed accounts and revoked senders are visible to the running bot on reload', chatTimeout, async (t) => {
  const r = await chatRig(t);
  await r.services.accounts.add({ ...r.account, id: 'secondary', address: 'secondary@example.test' }, r.password);
  await r.ready({ userIds: ['42', '43'], chatIds: ['42'] });
  r.chats.set(botId, { accountIds: ['secondary'] });
  r.chats.revoke(botId, { userIds: ['43'] });
  await r.clock.advance(5_000);
  const start = r.tg.sent.length;
  const next = r.tg.nextUpdate + 1;
  r.tg.say('/help', { from: 43, chat: 42 });
  await until('revoked sender update acknowledged', () => r.tg.polls.some(({ offset }) => (offset ?? 0) >= next), r.tick);
  assert.equal(r.tg.sent.length, start);
  const current = await r.command('/account', (text) => text.includes('secondary'));
  assert.ok(!current.includes('primary'));
  assert.ok(r.chats.senders(botId).some(({ userId }) => userId === '43'));
});

test('CHAT-03 shutdown cuts off both a hanging vendor poll and a hanging model', chatTimeout, async (t) => {
  const { localModel } = await import('./chat-harness.ts');
  const r = await chatRig(t, 'feishu');
  const model = await localModel(t, r);
  model.steps('hang');
  await r.add();
  r.chats.enable(botId);
  await r.chats.add({ id: 'hanging-poll', kind: 'telegram', content: 'full', accountIds: ['primary'], userIds: ['42'], chatIds: ['42'] }, { token: CHAT_TELEGRAM_TOKEN });
  r.chats.enable('hanging-poll');
  const polling = ({ url }: { url: URL }) => url.pathname.endsWith('/getUpdates');
  r.telegram.host.intercept = (request) => polling(request) ? 'hang' : undefined;
  const daemon = await r.start({ timings: { shutdownMs: 100, llmTimeoutMs: 20_000 } });
  r.fs.say('A model request that never answers');
  await until('both operations are hanging', () => model.asked('step').length && r.telegram.host.count(polling));
  const before = performance.now();
  await daemon.stop();
  assert.ok(performance.now() - before < 2_000);
  assert.ok(r.fs.links.every((link) => link.closed));
});

test('CHAT-02 doctor distinguishes disabled bots and diagnoses enabled bots without a daemon', chatTimeout, async (t) => {
  const { sql } = await import('./write-harness.ts');
  const r = await chatRig(t);
  await r.add({ chatIds: ['-100'] });
  const env = isolatedEnv(r.home);
  const doctor = async () => {
    const reply = await runCli(env, ['doctor', '--json'], { timeoutMs: 30_000 });
    const { checks } = JSON.parse(reply.stdout) as { checks: { name: string; detail: string; ok: boolean }[] };
    const own = checks.filter(({ name }) => name.includes(botId));
    assert.ok(own.length, 'doctor includes this bot');
    return { own, text: own.map(({ name, detail }) => name + ' ' + detail).join(' ').toLowerCase() };
  };
  assert.ok((await doctor()).own.every(({ ok }) => ok));
  r.chats.enable(botId);
  using db = sql(r.home);
  db.prepare("UPDATE chat_bots SET state='credential_missing' WHERE id=?").run(botId);
  const missing = await doctor();
  assert.ok(missing.own.some(({ ok }) => !ok));
  assert.match(missing.text, /credential|secret|keychain/);
  assert.match(missing.text, /group/);
  assert.match(missing.text, /model|commands/);
  assert.match(missing.text, /read[\s_-]*only/);
  db.prepare("UPDATE chat_bots SET state='off' WHERE id=?").run(botId);
  const stopped = await doctor();
  assert.ok(stopped.own.some(({ ok }) => !ok));
  assert.match(stopped.text, /daemon/);
  r.chats.disable(botId);
  assert.ok((await doctor()).own.every(({ ok }) => ok));
});
