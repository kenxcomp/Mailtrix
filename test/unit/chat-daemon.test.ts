import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { EngineCheckpoint } from '../../src/app/engine.ts';
import { simpleParser } from 'mailparser';
import { CHAT_TEXT, CODE_LINE } from '../../src/domain/contracts/chat-names.ts';
import { verifyChain } from '../../src/storage/audit.ts';
import { FakeFeishu, FEISHU_APP } from '../support/fake-feishu.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram } from '../support/fake-telegram.ts';
import { ScriptedModel } from '../support/scripted-model.ts';
import { eventually } from '../support/system.ts';
import { imapHome } from './support.ts';

const DAY = 24 * 60 * 60_000;

/** An IMAP account with two mails, a Telegram bot for user 42, and the engine as the daemon runs it. */
async function setup(t: TestContext, { model = false }: { model?: boolean } = {}) {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS', 'SPECIAL-USE'] });
  for (const [name, use] of [['Archive', '\\Archive'], ['Trash', '\\Trash'], ['Sent', '\\Sent'], ['Drafts', '\\Drafts'], ['Junk', '\\Junk']] as const) f.server.mailbox(name).specialUse = use;
  const smtp = await FakeSmtpServer.start({ ...f.cert, user: f.server.user, password: f.server.password, security: 'tls' });
  t.after(() => smtp.stop());
  await f.services.accounts.setSmtp('a', { host: smtp.host, port: smtp.port, tlsMode: 'tls', trustedCertPem: f.cert.cert, sentCopy: 'server' });
  await f.services.accounts.setWritePolicy('a', 'gated_send', { confirm: async () => 'a' });
  const scripted = await ScriptedModel.start(t);
  if (model) {
    await f.services.llm.add({ id: 'p', provider: 'openai-compatible', baseUrl: scripted.url, model: 'm', runsLocally: true }, null);
    f.services.llm.assign('a', 'p');
  }
  const telegram = await FakeTelegram.start(f.net, f.clock);
  const bot = telegram.add();
  await f.services.chats.add({ id: 'tg', kind: 'telegram', content: 'full', accountIds: ['a'], userIds: ['42'], chatIds: ['42'] }, { token: CHAT_TELEGRAM_TOKEN });
  f.receive({ from: 'Ann <ann@shop.test>', to: 'me@corp.test', subject: 'First', text: 'Can you come?' });
  f.receive({ from: 'Bob <bob@shop.test>', to: 'me@corp.test', subject: 'Second', text: 'Hello' });
  let hook: { at: EngineCheckpoint; bot?: string } | null = null;
  const passed: string[] = [];
  const start = async (more: Parameters<typeof f.engine>[0] = {}) => {
    const engine = await f.engine({ timings: { shutdownMs: 500 }, checkpoint: (name, { botId }) => { if (name.startsWith('chat.')) passed.push(`${name} ${botId}`); if (hook?.at === name) { hook = null; throw new Error('killed'); } }, ...more });
    await engine.start();
    return engine;
  };
  /** Time goes on until it is so. */
  const until = <T>(check: () => T, what?: string) => eventually(async () => { const found = check(); if (!found) await f.clock.advance(500); return found; }, 15_000, what);
  const state = () => f.rows('SELECT state FROM chat_bots').join();
  /** What the bot says next. */
  const ask = async (text: string | null, options?: Parameters<typeof bot.say>[1]) => { const before = bot.sent.length; bot.say(text, options); return until(() => bot.sent.slice(before).map((one) => one.text).join('\n'), `an answer to ${text}`); };
  const code = () => CODE_LINE.exec(bot.texts().join('\n').split(/(?=To confirm)/).at(-1)!)![1]!;
  return { ...f, smtp, scripted, telegram, bot, start, until, state, ask, code, passed, dieAt: (at: EngineCheckpoint) => { hook = { at }; } };
}

test('from a question to mail that is archived and sent, only with codes', async (t) => {
  const f = await setup(t, { model: true });
  f.services.chats.enable('tg');
  const engine = await f.start();
  await f.until(() => f.state() === 'ok', 'the connection');
  await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '2');
  const list = await f.ask('/unread');
  assert.match(list, /m1 [\s\S]*m2 /);
  const first = /(m\d) .*\n│ Ann/.exec(list)![1]!;
  const second = first === 'm1' ? 'm2' : 'm1';
  assert.match(await f.ask(`/archive ${second}`), CODE_LINE);
  assert.equal(f.server.mailbox('Archive').messages.length, 0);
  assert.equal(await f.ask(f.code()), 'Done.');
  assert.equal(f.server.mailbox('Archive').messages.length, 1);
  f.scripted.answer('draft', { body: 'I will **come**.' });
  f.scripted.steps({ step: 'draft_reply', mail: first, intent: 'say yes' }, { step: 'propose', proposal: { action: 'send' } });
  assert.match(await f.ask('tell Ann that I come'), /I will come\.[\s\S]*To confirm/);
  assert.match(await f.ask(`confirm ${f.code()}`), /^Done\./);
  assert.equal(f.smtp.deliveries.length, 1);
  assert.match(String((await simpleParser(f.smtp.deliveries[0]!.data)).html), /<strong>come<\/strong>/);
  assert.deepEqual(f.passed.filter((name) => /decided|request_done|finished|reported/.test(name)), Array.from({ length: 2 }, () => ['chat.decided tg', 'chat.request_done tg', 'chat.finished tg', 'chat.reported tg']).flat());
  assert.deepEqual(f.rows("SELECT DISTINCT actor FROM audit_log WHERE event LIKE 'approval.%' OR event LIKE 'confirmation.%'"), ['chat']);
  await engine.stop();
  assert.ok(verifyChain(f.db));
});

test('a stranger causes nothing, and a change of the lists is taken up while the daemon runs', async (t) => {
  const f = await setup(t);
  await f.start();
  f.services.chats.enable('tg');
  await f.until(() => f.state() === 'ok');
  f.bot.say('/unread', { from: 77 });
  f.bot.say('/unread', { from: 77, chat: 42 });
  await f.until(() => f.services.chats.senders('tg').length === 2);
  assert.match(await f.ask('/status'), /Bot: tg/);
  assert.equal(f.bot.sent.length, 1);
  assert.equal(f.rows('SELECT count(*) FROM chat_conversations').join(), '1');
  await f.ask('/unread');
  await f.ask('/archive m1');
  f.services.chats.revoke('tg', { userIds: ['42'] });
  f.services.chats.allow('tg', { userIds: ['43'] });
  const before = f.bot.sent.length;
  f.bot.say(f.code());
  await f.until(() => f.services.chats.senders('tg').some(({ userId }) => userId === '42'));
  assert.equal(f.bot.sent.length, before);
  assert.deepEqual(f.rows('SELECT state, reason FROM chat_confirmations'), ['ended revoked']);
  f.services.chats.disable('tg');
  await f.clock.advance(5000);
  const polls = await f.until(() => { const count = f.bot.polls.length; return count; });
  await f.clock.advance(60_000);
  assert.equal(f.bot.polls.length, polls);
  assert.equal(f.state(), 'off');
});

test('a crash at any point carries nothing out twice, and the user hears how it ended', async (t) => {
  for (const [at, archived, says] of [
    ['chat.received', 1, 'Done.'], ['chat.stored', 1, 'Done.'], ['chat.before_decision', 1, 'Done.'], ['chat.decided', 0, CHAT_TEXT.ended.interrupted],
    ['chat.request_done', 1, 'Done.'], ['chat.finished', 1, 'Done.'], ['chat.reported', 1, 'Done.'],
  ] as const) {
    const f = await setup(t);
    f.services.chats.enable('tg');
    const first = await f.start();
    await f.until(() => f.state() === 'ok');
    await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '2');
    await f.ask('/unread');
    await f.ask('/archive m1');
    f.dieAt(at);
    f.bot.say(f.code());
    await eventually(async () => { await f.clock.advance(500); return f.passed.at(-1) === `${at} tg`; }, 15_000, at);
    await first.stop();
    await f.start();
    await f.until(() => f.bot.texts().at(-1)?.startsWith(says), `${says} after ${at}`);
    await f.clock.advance(20_000);
    assert.equal(f.server.mailbox('Archive').messages.length, archived, at);
    assert.equal(f.rows("SELECT count(*) FROM operations WHERE kind = 'archive'").join(), String(archived), at);
    assert.equal(f.rows("SELECT count(*) FROM chat_confirmations WHERE state IN ('preparing','waiting','accepted')").join(), '0', at);
  }
});

test('a crash while a preview is shown leaves no code that counts', async (t) => {
  for (const at of ['chat.proposed', 'chat.part_sent'] as const) {
    const f = await setup(t);
    f.services.chats.enable('tg');
    const first = await f.start();
    await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '2' && f.state() === 'ok');
    await f.ask('/unread');
    f.dieAt(at);
    f.bot.say('/archive m1');
    await eventually(async () => { await f.clock.advance(500); return f.passed.at(-1) === `${at} tg`; }, 15_000, at);
    await first.stop();
    await f.start();
    await f.until(() => f.bot.texts().at(-1) === CHAT_TEXT.ended.not_shown);
    if (at === 'chat.part_sent') { const code = f.code(); assert.ok((await f.ask(code)).startsWith(CHAT_TEXT.nothingWaiting)); }
    assert.equal(f.server.mailbox('Archive').messages.length, 0);
  }
});

test('refused login, another poller, a cut connection and a sleep', async (t) => {
  const f = await setup(t);
  f.bot.taken = true;
  f.services.chats.enable('tg');
  await f.start();
  await f.until(() => f.state() === 'conflict');
  const polls = f.bot.polls.length;
  await f.clock.advance(4 * 60_000);
  assert.equal(f.bot.polls.length, polls);
  f.bot.taken = false;
  await f.until(() => f.state() === 'ok');
  // Messages of a night are not acted on.
  f.bot.say('/unread');
  await f.until(() => f.bot.sent.length === 1);
  f.bot.say('/unread', { date: new Date(f.clock.now().getTime() - 2 * 60 * 60_000) });
  await f.until(() => f.bot.texts().at(-1) === CHAT_TEXT.oldMessages(1));
  const before = f.bot.polls.length;
  await f.clock.jump(8 * 60 * 60_000);
  await f.until(() => f.bot.polls.length > before);
  f.bot.revoked = true;
  f.bot.release();
  await f.until(() => f.state() === 'auth_failed');
  const asked = f.telegram.host.requests.length;
  await f.clock.advance(DAY / 24);
  assert.equal(f.telegram.host.requests.length, asked);
});

test('a code and /cancel do not wait for a model that hangs, nor does the daemon when it stops', async (t) => {
  const f = await setup(t, { model: true });
  f.services.chats.enable('tg');
  const engine = await f.start();
  await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '2' && f.state() === 'ok');
  await f.ask('/unread');
  await f.ask('/archive m1');
  f.scripted.steps('hang');
  f.bot.say('and what else is there?');
  await f.until(() => f.scripted.asked('step').length === 1);
  assert.equal(await f.ask(f.code()), 'Done.');
  const began = performance.now();
  await engine.stop();
  assert.ok(performance.now() - began < 4000);
});

test('Feishu: a lost connection and a restart between the preview and the code', async (t) => {
  const f = await setup(t);
  const feishu = await FakeFeishu.start(f.net, f.clock);
  await f.services.chats.add({ id: 'fs', kind: 'feishu', content: 'full', accountIds: ['a'], userIds: ['ou_user0000000001'], chatIds: ['oc_private0001'] }, FEISHU_APP);
  f.services.chats.enable('fs');
  const first = await f.start({ sockets: feishu.sockets });
  const isOpen = () => feishu.links.some(({ closed }) => !closed);
  await f.until(() => isOpen() && f.rows('SELECT count(*) FROM triage_results').join() === '2');
  const ask = async (text: string) => { const before = feishu.sent.length; const id = feishu.say(text); const answer = await f.until(() => feishu.texts().slice(before).join('\n'), `an answer to ${text}`); assert.equal(feishu.acks(id)[0]?.code, 200); return answer; };
  assert.match(await ask('/unread'), /m1 /);
  assert.match(await ask('/archive m1'), CODE_LINE);
  const code = CODE_LINE.exec(feishu.texts().at(-1)!)![1]!;
  feishu.link.close();
  await f.until(isOpen, 'the next connection');
  await first.stop();
  await f.start({ sockets: feishu.sockets });
  await f.until(isOpen, 'the connection after the restart');
  assert.equal(await ask(code), 'Done.');
  assert.equal(f.server.mailbox('Archive').messages.length, 1);
});

test('a draft that is changed while it is being sent stays the one of the chat', async (t) => {
  const f = await setup(t);
  f.services.chats.enable('tg');
  await f.start();
  await f.until(() => f.state() === 'ok');
  const send = async (text: string) => { await f.ask(`/body ${text}`); assert.match(await f.ask('/send'), CODE_LINE); };
  await f.ask('/new eve@typed.test');
  await send('The first text.');
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  f.smtp.fault = ({ name }) => (name === 'MESSAGE' ? { kind: 'wait', until: held } : undefined);
  f.bot.say(f.code());
  await f.until(() => f.smtp.commands.some(({ name }) => name === 'MESSAGE'), 'the text at the server');
  assert.match(await f.ask('/body The second text.'), /The second text\./);
  release();
  await f.until(() => f.bot.texts().some((text) => text.startsWith('Done.')), 'the report');
  assert.match((await simpleParser(f.smtp.deliveries[0]!.data)).text!, /The first text\./);
  assert.match(await f.ask('/draft'), /The second text\./);
  // Without a change it goes away as before.
  assert.match(await f.ask('/send'), CODE_LINE);
  assert.match(await f.ask(f.code()), /^Done\./);
  assert.match(await f.ask('/draft'), /There is no draft/);
});

test('a forward with the files of the original and one from the chat, a folder and a deletion', async (t) => {
  const f = await setup(t);
  f.server.mailbox('Projects');
  f.receive({ from: 'Ann <ann@shop.test>', to: 'me@corp.test', subject: 'Plans', text: 'See the file.', attachments: [{ name: 'original.txt', content: 'the original bytes' }] });
  f.services.chats.enable('tg');
  await f.start();
  await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '3' && f.state() === 'ok');
  const plans = /(m\d+) /.exec(await f.ask('/search Plans'))![1]!;
  assert.match(await f.ask(`/forward ${plans} eve@typed.test`), /Draft: forward/);
  const file = f.bot.file(Buffer.from('from the chat'));
  assert.match(await f.ask(null, { extra: { document: { file_id: file, file_name: 'extra.txt', file_size: 13 } } }), /extra\.txt/);
  await f.until(() => f.rows("SELECT attachments_state FROM drafts").join() === 'ready', 'the original files');
  if (!/extra/.test(await f.ask('/draft'))) await f.ask('/attach 1');
  const preview = await f.ask('/send');
  assert.match(preview, /original\.txt[\s\S]*extra\.txt|extra\.txt[\s\S]*original\.txt/);
  assert.match(await f.ask(f.code()), /^Done\./);
  const sent = await simpleParser(f.smtp.deliveries[0]!.data);
  assert.deepEqual(sent.attachments.map(({ filename, content }) => `${filename}: ${content}`).sort(), ['extra.txt: from the chat', 'original.txt: the original bytes']);
  assert.match(await f.ask(`/move ${plans} Nowhere`), /no folder with this name/);
  assert.match(await f.ask(`/move ${plans} Trash`), /trash, junk, drafts or sent/);
  assert.match(await f.ask(`/move ${plans} Projects`), /Projects[\s\S]*To confirm/);
  assert.equal(await f.ask(f.code()), 'Done.');
  assert.equal(f.server.mailbox('Projects').messages.length, 1);
  await f.ask('/unread');
  const other = /(m\d+) .*\n│ Bob/.exec(f.bot.texts().at(-1)!)![1]!;
  assert.match(await f.ask(`/delete ${other}`), /^MOVE TO TRASH/);
  assert.equal(await f.ask(f.code()), 'Done.');
  assert.equal(f.server.mailbox('Trash').messages.length, 1);
  assert.equal(f.rows("SELECT count(*) FROM audit_log WHERE event = 'chat.request' AND detail_json LIKE '%telegram.file%'").join(), '1');
  // Neither the token nor an address of a file is anywhere in the database.
  for (const { name } of f.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '%fts%'").all()) assert.doesNotMatch(JSON.stringify(f.db.prepare(`SELECT * FROM "${name}"`).all()), /chat-bot-token|api\.telegram\.org/, String(name));
});

test('a user who is taken off while the model answers hears nothing more, also not about what waits', async (t) => {
  const f = await setup(t, { model: true });
  f.services.chats.enable('tg');
  await f.start();
  await f.until(() => f.rows('SELECT count(*) FROM triage_results').join() === '2' && f.state() === 'ok');
  await f.ask('/unread');
  const before = f.bot.sent.length;
  f.scripted.steps(async () => {
    await eventually(() => f.rows("SELECT count(*) FROM chat_inbox WHERE state = 'waiting'").join() === '1', 10_000, 'the second message');
    f.services.chats.revoke('tg', { userIds: ['42'] });
    f.services.chats.allow('tg', { userIds: ['43'] });
    return { step: 'reply', text: 'It says: Can you come?' };
  });
  f.bot.say('what does m1 say?');
  f.bot.say('/show m1');
  await f.until(() => f.rows("SELECT count(*) FROM chat_inbox WHERE state = 'done'").join() === '3', 'the end of both messages');
  await f.clock.advance(10_000);
  assert.equal(f.bot.sent.length, before);
  assert.equal(f.scripted.asked('step').length, 1);
});
