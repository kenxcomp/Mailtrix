import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { payloadHash } from '../../src/approval/hash.ts';
import { canonicalBatch, canonicalLocal } from '../../src/domain/contracts/canonical.ts';
import { createEngine, type EngineDeps } from '../../src/app/engine.ts';
import { CODE_LINE, type ChatContent } from '../../src/domain/contracts/chat-names.ts';
import { FakeZone } from '../support/fakes.ts';
import { FakeTelegram, CHAT_TELEGRAM_TOKEN } from '../support/fake-telegram.ts';
import { FakeFeishu, FEISHU_APP } from '../support/fake-feishu.ts';
import type { FakeImapOptions } from '../support/fake-imap.ts';
import { ScriptedModel } from '../support/scripted-model.ts';
import { VendorNet } from '../support/vendor-net.ts';
import { writeRig } from './write-harness.ts';

export const chatTimeout = { timeout: 90_000 };
export const botId = 'chat-fixture';

export async function until<T>(description: string, probe: () => T, tick?: () => Promise<void>): Promise<NonNullable<T>> {
  const deadline = performance.now() + 3_000;
  let nextTick = 0;
  do {
    const value = probe();
    if (value) return value;
    if (tick && performance.now() >= nextTick) {
      await tick();
      nextTick = performance.now() + 50;
    }
    await delay(10);
  } while (performance.now() < deadline);
  return assert.fail(`Timed out waiting for ${description}`);
}

export async function chatRig(t: TestContext, kind: 'telegram' | 'feishu' = 'telegram', imap?: Partial<FakeImapOptions>, identity?: { user: string; chat: string }) {
  const zone = new FakeZone('UTC');
  let net: VendorNet | undefined;
  const http: NonNullable<EngineDeps['http']> = (request, signal) => {
    assert.ok(net, 'chat HTTP fixture must be configured before any HTTP request');
    return net.transport(request, signal);
  };
  const r = await writeRig(t, {
    ...(imap ? { imap } : {}),
    services: { http, zone: zone.read },
    engine: { http, zone: zone.read },
  });
  const { clock } = r;
  const vendorNet = new VendorNet(t, clock);
  net = vendorNet;
  t.after(() => assert.deepEqual(vendorNet.escaped, []));
  const telegram = await FakeTelegram.start(vendorNet, clock);
  const tg = telegram.add();
  const fs = await FakeFeishu.start(vendorNet, clock);
  const logLines: unknown[] = [];
  const common = { home: r.home, clock, credentials: r.credentials, http, zone: zone.read,
    sockets: fs.sockets, notifier: r.notifier, random: () => 0.5, logger: { log: (...args) => { logLines.push(args); } } } satisfies Partial<EngineDeps>;
  t.after(() => tg.release());
  const chats = r.services.chats;
  const users = identity ? [identity.user] : kind === 'telegram' ? ['42'] : ['ou_user0000000001'];
  const destinations = identity ? [identity.chat] : kind === 'telegram' ? ['42'] : ['oc_private0001'];
  const tick = () => clock.advance(1_000);
  async function add(options: { content?: ChatContent; accountIds?: string[]; userIds?: string[]; chatIds?: string[]; id?: string } = {}) {
    await chats.add({ id: botId, kind, content: 'full', accountIds: ['primary'], userIds: users, chatIds: destinations, ...options },
      kind === 'telegram' ? { token: CHAT_TELEGRAM_TOKEN } : FEISHU_APP);
  }
  async function open(options: Partial<EngineDeps> = {}) {
    const engine = await createEngine({ ...common, ...options, timings: { shutdownMs: 250, ...options.timings } });
    t.after(async () => { await engine.stop(); tg.release(); });
    return engine;
  }
  async function start(options: Partial<EngineDeps> = {}) {
    const pastPolls = tg.polls.length;
    const engine = await open(options);
    await engine.start();
    await until(`${kind} connection`, () => kind === 'telegram' ? tg.polls.length > pastPolls : fs.links.some((link) => !link.closed), tick);
    await tick();
    return engine;
  }
  const tgSender = identity ? { from: Number(identity.user), chat: Number(identity.chat) } : {};
  const fsSender = identity ? { from: identity.user, chat: identity.chat } : {};
  const say = (message: string) => kind === 'telegram' ? tg.say(message, tgSender) : fs.say(message, fsSender);
  const texts = () => kind === 'telegram' ? tg.texts(identity ? Number(identity.chat) : undefined) : fs.texts(identity?.chat);
  async function command(message: string, predicate: (text: string) => boolean = () => true) {
    const outgoingPending = () => r.rows("SELECT id FROM chat_outbox WHERE state IN ('pending','sending')").length;
    await until('prior chat output drained', () => outgoingPending() === 0, tick);
    const count = texts().length;
    await tick();
    const key = kind === 'telegram' ? String(tg.nextUpdate) : fs.event({ text: message, ...fsSender });
    if (typeof key === 'string') tg.say(message, tgSender);
    else fs.push(key);
    const externalKey = typeof key === 'string' ? key : key.message_id;
    return until(`a complete reply to ${message.split(' ')[0]}`, () => {
      const done = r.rows("SELECT id FROM chat_inbox WHERE bot_id=? AND external_key=? AND state='done'", botId, externalKey).length;
      return done && outgoingPending() === 0 ? texts().slice(count).find(predicate) : undefined;
    }, tick);
  }
  async function propose(message: string) {
    const previous = new Set(r.rows('SELECT id FROM chat_confirmations').map(({ id }) => id));
    const preview = await command(message, (text) => CODE_LINE.test(text));
    const confirmation = await until('a completely shown new confirmation', () =>
      r.rows("SELECT * FROM chat_confirmations WHERE state='waiting'").find(({ id }) => !previous.has(id)), tick);
    const requests = r.rows('SELECT a.* FROM approval_requests a JOIN chat_confirmation_requests q ON q.request_id=a.id WHERE q.confirmation_id=? ORDER BY q.position', confirmation.id!);
    const bindings = requests.map((request) => {
      const sha256 = payloadHash(request as unknown as Parameters<typeof payloadHash>[0]);
      assert.equal(request.payload_sha256, sha256);
      return { id: String(request.id), payload_sha256: sha256 };
    });
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const hash = confirmation.kind === 'request' ? bindings[0]?.payload_sha256 : confirmation.kind === 'batch' ? digest(canonicalBatch(bindings)) :
      digest(canonicalLocal(String(confirmation.kind), String(confirmation.id), confirmation.account_id === null ? null : String(confirmation.account_id),
        JSON.parse(String(confirmation.content_json))));
    const code = CODE_LINE.exec(preview)![1]!;
    assert.equal(confirmation.sha256, hash);
    assert.equal(code, hash?.slice(0, 6));
    assert.equal(Number(confirmation.expires_at) - Number(confirmation.shown_at), 900_000);
    return { preview, code, confirmation, requests, hash: hash! };
  }
  async function ready(options: Parameters<typeof add>[0] = {}, deps: Partial<EngineDeps> = {}) {
    await add(options);
    chats.enable(options.id ?? botId);
    await start(deps);
  }
  const audit = (event: string) => r.rows('SELECT * FROM audit_log WHERE actor=? AND event=? ORDER BY id', 'chat', event);
  function assertPrivate(...markers: string[]) {
    const tables = r.rows("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const data = tables.map(({ name }) => r.rows(`SELECT * FROM "${String(name).replaceAll('"', '""')}"`));
    const logFiles = readdirSync(r.home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.log(?:\.\d+)?$/.test(entry.name));
    const logs = logFiles.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    const evidence = JSON.stringify([data, logs, logLines, tg.sent, fs.sent]);
    for (const marker of markers) assert.ok(!evidence.includes(marker), 'a private fixture value escaped into persisted or outgoing data');
  }
  return { ...r, clock, net: vendorNet, telegram, tg, fs, chats, add, open, start, ready, tick, command, propose, say, texts, audit, assertPrivate };
}

export type ChatRig = Awaited<ReturnType<typeof chatRig>>;

export async function localModel(t: TestContext, r: ChatRig, dailyLimit?: number) {
  const model = await ScriptedModel.start(t);
  await r.services.llm.add({ id: 'fixture', provider: 'openai-compatible', baseUrl: model.url, model: 'fixture', runsLocally: true, ...(dailyLimit === undefined ? {} : { dailyLimit }) }, null);
  r.services.llm.assign('primary', 'fixture');
  return model;
}
