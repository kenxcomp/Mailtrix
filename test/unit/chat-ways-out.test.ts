import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatBots } from '../../src/app/chat-worker.ts';
import { silentLogger } from '../../src/app/logger.ts';
import { Vitals } from '../../src/app/vitals.ts';
import { encodeBundle, writeBundle } from '../../src/credentials/bundle.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import type { ChatFile } from '../../src/chat/transport.ts';
import { callVendor } from '../../src/chat/vendor-call.ts';
import { Secret } from '../../src/domain/secret.ts';
import { deleteBot, disableBot, enableBot, getBot, removeAllowed } from '../../src/storage/chat-bots.ts';
import { insertInbox } from '../../src/storage/chat-inbox.ts';
import { queueLine } from '../../src/storage/chat-outbox.ts';
import { Writer } from '../../src/storage/writer.ts';
import { insertProfile } from '../../src/storage/accounts.ts';
import { EgressStorage } from '../../src/storage/egress.ts';
import { LlmRunner } from '../../src/triage/runner.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeFeishu, FEISHU_APP } from '../support/fake-feishu.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { CHAT_TELEGRAM_TOKEN, FakeTelegram, telegramCall } from '../support/fake-telegram.ts';
import { eventually } from '../support/system.ts';
import { approving, hasCode, seedBot, seedConversation } from './chat-support.ts';
import { hubHome } from './hub-support.ts';

/**
 * Every way out of a worker, against every change that takes away its permission. The change comes at the last wait before
 * the way out, while the worker itself still knows nothing of it. Everything but the services, the mail server and the client of the model is real.
 */

const cert = selfSignedCert();
const PEOPLE = { telegram: { user: '42', chat: '42', others: ['43'] }, feishu: { user: 'ou_user0000000001', chat: 'oc_private0001', others: ['ou_2'] } } as const;
type Kind = keyof typeof PEOPLE;
const NOTHING = { requests: 0, prompts: 0, connections: 0, logins: 0, folders: 0, audits: 0 };

async function setup(t: TestContext, kind: Kind) {
  const f = hubHome(t);
  const { user, chat, others } = PEOPLE[kind];
  const seed = { kind, users: [user, ...others], chats: [chat, ...others] };
  seedBot(f.db, seed);
  const { credentialRef, revision } = getBot(f.db, 'bot')!;
  const parts = encodeBundle(credentialRef, kind === 'telegram' ? { token: CHAT_TELEGRAM_TOKEN } : FEISHU_APP);
  f.db.prepare('UPDATE credential_refs SET parts = ? WHERE ref = ?').run(parts.length, credentialRef);
  await writeBundle(f.credentials, credentialRef, parts);
  const telegram = await FakeTelegram.start(f.net, f.clock);
  const tg = telegram.add();
  const feishu = await FakeFeishu.start(f.net, f.clock);
  const conversation = seedConversation(f.db, { user, chat });

  /** What happens at the point that a case names, once, and what the worker had done by then. */
  let armed: { at: string; run: () => void } | null = null;
  const seen = { ...NOTHING };
  let isPast = false;
  const asked = { prompts: 0 };
  const imap: { server: FakeImapServer | null } = { server: null };
  const now = () => ({
    requests: f.net.sent.filter(({ url }) => /\/sendMessage$|\/file\/bot|\/im\/v1\/messages/.test(url)).length, prompts: asked.prompts, connections: imap.server?.connections ?? 0,
    logins: imap.server?.commands.filter(({ name }) => name === 'LOGIN' || name === 'AUTHENTICATE').length ?? 0,
    // The library asks for `LIST "" ""` by itself while it connects, which names no folder.
    folders: imap.server?.commands.filter(({ name, args }) => name === 'LIST' && args.includes('*')).length ?? 0, audits: Number(f.rows("SELECT count(*) FROM audit_log WHERE event = 'chat.request'")[0]),
  });
  const reach = (at: string) => {
    if (armed?.at !== at) return;
    const { run } = armed;
    armed = null;
    run();
    Object.assign(seen, now());
    isPast = true;
  };
  let tokens = 0;
  let isSpent = false;
  feishu.host.intercept = ({ url: { pathname } }) => {
    if (pathname.endsWith('/tenant_access_token/internal')) { tokens += 1; reach(tokens === 1 ? 'token' : 'renewal'); }
    if (/\/messages$|\/resources\//.test(pathname) && armed?.at === 'renewal' && !isSpent) { isSpent = true; return { status: 400, json: { code: 99991663, msg: 'invalid' } }; }
    return undefined;
  };
  telegram.host.intercept = (request) => { const { method } = telegramCall(request); if (method === 'getFile') reach('getFile'); if (method === 'getUpdates') reach('poll'); return undefined; };
  const model = { answer: (): string => JSON.stringify({ step: 'reply', text: 'BODYTEXT' }) };
  const vitals = new Vitals();
  const writer = new Writer(f.db, vitals.assertAlive);
  insertProfile(f.db, { id: 'p', generation: 'g', credentialRef: null, provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', runsLocally: true, dailyLimit: 500 });
  f.db.exec("UPDATE accounts SET llm_profile_id = 'p' WHERE id = 'a'");
  const runner = new LlmRunner({
    egress: new EgressStorage(f.db, writer, () => f.clock.now(), 'daemon', () => ''), credentials: f.credentials, http: f.net.transport, clock: f.clock, timings: { attemptMs: 5_000, totalMs: 5_000 },
    checkpoint: async (name) => { await delay(1); reach(name); },
    createClient: () => ({ complete: async () => { asked.prompts += 1; await delay(1); return model.answer(); } }),
  });
  const tasks = new Set<Promise<void>>();
  const credentials = Object.assign(Object.create(f.credentials) as typeof f.credentials, { get: async (ref: string) => { const secret = await f.credentials.get(ref); await delay(1); if (ref !== credentialRef && !ref.startsWith(`${credentialRef}-`)) reach('login'); return secret; } });
  const bots = createChatBots({
    ...approving(f), db: f.db, home: f.home, writer, clock: f.clock, vitals, logger: silentLogger, random: () => 0.5, http: f.net.transport, sockets: feishu.sockets,
    credentials, redactor: createRedactor(), timings: {}, runnerFor: () => runner, reach: async () => {}, operationReach: async () => {},
    track: (task) => { const kept = task.finally(() => { tasks.delete(kept); }); tasks.add(kept); },
  });

  let key = 0;
  const put = (typed: string | null, files: ChatFile[] = []) => {
    key += 1;
    insertInbox(f.db, { botId: 'bot', key: `m${key}`, conversationId: conversation, sentAt: f.now(), payload: { typed, quoted: null, files, leftOut: null } }, f.now());
  };
  /** The mail `m1`, on an account that may move it. */
  const withMail = async () => {
    const id = f.mail({ subject: 'Hello', body: 'BODYTEXT' });
    f.db.prepare('UPDATE chat_conversations SET handles_json = ? WHERE id = ?').run(JSON.stringify({ next: 2, messages: { m1: id } }), conversation);
  };
  const withServer = async () => {
    await withMail();
    const server = imap.server = await FakeImapServer.start({ security: 'tls', ...cert, extensions: ['MOVE', 'UIDPLUS'] });
    // With it the library sends one more command between the greeting and the login.
    server.extensions.add('ID');
    t.after(() => server.stop());
    server.mailbox('Work');
    server.fault = ({ name }) => { if (name === 'ID') reach('greeted'); if (name === 'LOGIN' || name === 'AUTHENTICATE') reach('logged in'); return undefined; };
    f.db.prepare("UPDATE accounts SET host = ?, port = ?, username = ?, trusted_cert_pem = ?, write_policy = 'gated_send', granted_policy = 'gated_send' WHERE id = 'a'").run(server.host, server.port, server.user, cert.cert);
    await f.credentials.set(String(f.db.prepare("SELECT credential_ref FROM accounts WHERE id = 'a'").get()!['credential_ref']), new Secret(server.password));
  };
  /** Set up anew under the same id, with the same revision and no secret, so that whatever is stored for it comes from the old worker. */
  const setUpAgain = () => {
    deleteBot(f.db, 'bot');
    seedBot(f.db, { ...seed, createdAt: f.now(), at: f.now() });
    assert.equal(getBot(f.db, 'bot')!.revision, revision);
  };
  /** Until nothing is on its way any more: a poll waits for the clock, and the clock stands still. */
  const quiet = async () => {
    for (let calm = 0, before = ''; calm < 12; calm += 1) {
      await delay(5);
      const state = JSON.stringify([f.net.sent.length, now(), f.rows('SELECT state FROM chat_inbox'), f.rows('SELECT state FROM chat_outbox')]);
      if (state !== before) { calm = 0; before = state; }
    }
  };
  return {
    ...f, kind, bots, tg, feishu, model, conversation, put, withMail, withServer, setUpAgain, quiet, person: { user, chat },
    /** `change` runs when the worker is at this point. */
    changeAt: (at: string, change: () => void) => { armed = { at, run: change }; },
    isPast: () => isPast, reached: reach,
    stop: async () => { vitals.cutOff(); tg.release(); await Promise.all(tasks); },
    /** What the worker did after the change. */
    after: () => { const late = now(); return { requests: late.requests - seen.requests, prompts: late.prompts - seen.prompts, connections: late.connections - seen.connections, logins: late.logins - seen.logins, folders: late.folders - seen.folders, audits: late.audits - seen.audits }; },
  };
}
type Home = Awaited<ReturnType<typeof setup>>;

const CHANGES: Record<string, (f: Home) => void> = {
  'the user is taken off': (f) => { removeAllowed(f.db, 'bot', 'user', f.person.user); },
  'the chat is taken off': (f) => { removeAllowed(f.db, 'bot', 'chat', f.person.chat); },
  'the bot is disabled': (f) => { disableBot(f.db, 'bot'); },
  'the bot only looks for ids': (f) => { enableBot(f.db, 'bot', true, f.now()); },
  'the bot is set up again': (f) => { f.setUpAgain(); },
};
const FILE: ChatFile = { kind: 'document', id: 'file_1', messageId: 'om_1', name: 'a.txt', size: 5 };
const BROKEN = "SELECT text FROM chat_outbox WHERE text LIKE '%because of an error in Mailtrix%'";
const DRAFT = { step: 'draft_reply', mail: 'm1', intent: 'yes' };

interface Way {
  kind: Kind;
  /** The last wait before the way out. */
  at: string;
  begin: (f: Home) => void | Promise<void>;
  /** What it does there while nothing is changed: without it the rest would prove nothing. */
  allowed: (f: Home) => void;
  /** More than that nothing is asked for. */
  denied?: (f: Home, change: string) => void;
  /** Rows of the log for what was asked for before the change. */
  audits?: number;
  /** Changes that make no sense here. */
  leftOut?: readonly string[];
}
const asks = (what: keyof typeof NOTHING, count = 1) => (f: Home): void => { assert.ok(f.after()[what] >= count, `${what}: ${JSON.stringify(f.after())}`); };
const refused = (f: Home): string[] => f.rows("SELECT outcome, json_extract(detail_json, '$.request'), json_extract(detail_json, '$.code') FROM audit_log WHERE event = 'chat.request'");
const none = (sql: string) => (f: Home): void => { assert.deepEqual(f.rows(sql), []); };

const WAYS: Record<string, Way> = {
  'a question to a model': {
    kind: 'telegram', at: 'llm.before_authorize', begin: (f) => { f.put('read it'); }, allowed: asks('prompts'),
    // Known in time, so it is not even counted.
    denied: none("SELECT id FROM audit_log WHERE event = 'llm.request'"),
  },
  'a question to a model that is authorized already': { kind: 'telegram', at: 'llm.after_authorize', begin: (f) => { f.put('read it'); }, allowed: asks('prompts') },
  'a file of Feishu behind the token': {
    kind: 'feishu', at: 'token', begin: (f) => { f.feishu.resource('om_1', 'file_1', Buffer.from('bytes')); f.put(null, [FILE]); },
    allowed: (f) => { assert.equal(f.rows('SELECT id FROM chat_files').length, 1); }, denied: none('SELECT id FROM chat_files'),
  },
  'a file of Telegram behind getFile': {
    kind: 'telegram', at: 'getFile', begin: (f) => { f.put(null, [{ ...FILE, id: f.tg.file(Buffer.from('bytes')) }]); },
    allowed: (f) => { assert.equal(f.rows('SELECT id FROM chat_files').length, 1); }, denied: none('SELECT id FROM chat_files'),
  },
  'the mail server behind the login in the Keychain': { kind: 'telegram', at: 'login', begin: async (f) => { await f.withServer(); f.put('/move m1 Work'); }, allowed: asks('connections') },
  'the login at the mail server behind its greeting': { kind: 'telegram', at: 'greeted', begin: async (f) => { await f.withServer(); f.put('/move m1 Work'); }, allowed: asks('logins') },
  'the folders of the mail server behind the connection': { kind: 'telegram', at: 'logged in', begin: async (f) => { await f.withServer(); f.put('/move m1 Work'); }, allowed: asks('folders') },
  'a write to the database after a model': {
    kind: 'telegram', at: 'writing', begin: async (f) => {
      await f.withMail();
      f.model.answer = () => { f.model.answer = () => { f.reached('writing'); return JSON.stringify({ body: 'Yes.' }); }; return JSON.stringify(DRAFT); };
      f.put('answer it');
    },
    allowed: (f) => { assert.equal(f.rows('SELECT id FROM drafts').length, 1); }, denied: none('SELECT id FROM drafts'),
  },
  'an answer behind the token': { kind: 'feishu', at: 'token', begin: (f) => { f.put('/status'); }, allowed: asks('requests') },
  'an answer behind the renewal of a spent token': { kind: 'feishu', at: 'renewal', begin: (f) => { f.put('/status'); }, allowed: asks('requests'), audits: 1, denied: (f) => { assert.deepEqual(refused(f), ['rejected feishu.send auth_failed']); } },
  'a line of the outbox behind the renewal of a spent token': {
    kind: 'feishu', at: 'renewal', begin: (f) => { queueLine(f.db, f.conversation, 'Done.', f.now()); }, allowed: asks('requests'), audits: 1,
    // The same as for a line that was stopped before its first request.
    denied: (f, change) => {
      assert.deepEqual(refused(f), ['rejected feishu.send auth_failed']);
      assert.deepEqual(f.rows('SELECT state, attempts FROM chat_outbox'), change.includes('again') ? [] : change.includes('taken off') ? ['failed 1'] : ['pending 0']);
    },
  },
  'a file of Feishu behind the renewal of a spent token': {
    kind: 'feishu', at: 'renewal', begin: (f) => { f.feishu.resource('om_1', 'file_1', Buffer.from('bytes')); f.put(null, [FILE]); }, audits: 1,
    allowed: (f) => { assert.equal(f.rows('SELECT id FROM chat_files').length, 1); },
    denied: (f) => { assert.deepEqual(refused(f), ['rejected feishu.resource auth_failed']); none('SELECT id FROM chat_files')(f); },
  },
  'a part of a preview': {
    kind: 'feishu', at: 'token', begin: (f) => { f.put('/remember Be brief'); }, allowed: asks('requests'),
    // It ends without a word, also where the bot is on again later.
    denied: (f) => { assert.deepEqual(f.rows("SELECT state FROM chat_confirmations WHERE state <> 'ended'"), []); none('SELECT text FROM chat_outbox')(f); },
  },
  'a line of the outbox': {
    kind: 'feishu', at: 'token', begin: (f) => { queueLine(f.db, f.conversation, 'Done.', f.now()); }, allowed: asks('requests'),
    // It waits only for a bot that is silent, and stopping it was no attempt.
    denied: (f, change) => { assert.deepEqual(f.rows('SELECT state, attempts FROM chat_outbox'), change.includes('again') ? [] : change.includes('taken off') ? ['failed 1'] : ['pending 0']); },
  },
  'the word about a broken turn': {
    kind: 'telegram', at: 'writing', begin: (f) => { f.model.answer = () => { f.reached('writing'); throw new TypeError('broken'); }; f.put('read it'); },
    allowed: (f) => { assert.equal(f.rows(BROKEN).length, 1); }, denied: none(BROKEN),
  },
  'messages with their cursor': {
    kind: 'telegram', at: 'poll', begin: (f) => { f.tg.say('/status'); }, allowed: (f) => { assert.equal(f.rows('SELECT id FROM chat_inbox').length, 1); assert.equal(f.rows('SELECT cursor FROM chat_bots WHERE cursor IS NOT NULL').length, 1); },
    denied: (f, change) => {
      none('SELECT id FROM chat_inbox')(f);
      // Where the bot is the same and on, the next worker has read and refused the message.
      if (/disabled|again/.test(change)) none('SELECT cursor FROM chat_bots WHERE cursor IS NOT NULL')(f);
    },
  },
  'the state of the bot': {
    kind: 'telegram', at: 'poll', begin: (f) => { f.tg.say('/status'); }, allowed: (f) => { assert.equal(getBot(f.db, 'bot')!.state, 'ok'); },
    denied: (f) => { const { state, lastOkAt } = getBot(f.db, 'bot')!; assert.deepEqual([state === 'ok', lastOkAt], [false, null]); },
    // The bot stays the same one and on, so its next worker connects and says so rightly.
    leftOut: ['the user is taken off', 'the chat is taken off', 'the bot only looks for ids'],
  },
};

for (const [name, way] of Object.entries(WAYS)) {
  const run = async (t: TestContext, change: (f: Home) => void, check: (f: Home) => void): Promise<void> => {
    const f = await setup(t, way.kind);
    try {
      f.changeAt(way.at, () => { change(f); });
      await way.begin(f);
      f.bots.reload();
      await eventually(() => f.isPast(), 5_000, `${name}: ${way.at}`);
      await f.quiet();
      check(f);
    } finally {
      // While the database is still open.
      await f.stop();
    }
  };
  test(`way out: ${name}, open while nothing is changed`, (t) => run(t, () => {}, way.allowed));
  for (const [change, make] of Object.entries(CHANGES)) {
    if (way.leftOut?.includes(change)) continue;
    test(`way out: ${name}, closed when ${change}`, (t) => run(t, make, (f) => {
      assert.deepEqual(f.after(), { ...NOTHING, audits: way.audits ?? 0 });
      way.denied?.(f, change);
      if (change === 'the bot is set up again') {
        for (const table of ['chat_conversations', 'chat_inbox', 'chat_outbox', 'chat_entries', 'chat_confirmations', 'chat_files']) none(`SELECT * FROM ${table}`)(f);
        none("SELECT id FROM chat_bots WHERE cursor IS NOT NULL OR last_ok_at IS NOT NULL OR state = 'ok'")(f);
      }
    }));
  }
}

test('a request that carries a message or a file is refused without somebody to ask, before it is made', async () => {
  let made = 0;
  const deps = { timeoutMs: 1_000, http: async () => { made += 1; return { status: 200, headers: {}, body: '{}' }; } };
  const { signal } = new AbortController();
  const telegram = `https://api.telegram.org/bot${CHAT_TELEGRAM_TOKEN}`;
  const feishu = 'https://open.feishu.cn/open-apis';
  for (const [method, url] of [
    ['POST', `${telegram}/sendMessage`], ['POST', `${telegram}/getFile`], ['GET', `https://api.telegram.org/file/bot${CHAT_TELEGRAM_TOKEN}/documents/a.txt`],
    ['POST', `${feishu}/im/v1/messages?receive_id_type=chat_id`], ['GET', `${feishu}/im/v1/messages/om_1/resources/file_1?type=file`],
  ] as const) {
    await assert.rejects(callVendor(deps, { method, url }, signal), hasCode('protocol_error'), url);
    await assert.rejects(callVendor(deps, { method, url, isWanted: () => false }, signal), hasCode('conflict'), url);
    assert.equal(made, 0, url);
    await callVendor(deps, { method, url, isWanted: () => true }, signal);
    assert.equal(made, 1, url);
    made = 0;
  }
  await callVendor(deps, { method: 'POST', url: `${telegram}/getMe` }, signal);
  assert.equal(made, 1);
});
