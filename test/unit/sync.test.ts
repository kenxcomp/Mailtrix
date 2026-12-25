import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createMessageReader } from '../../src/app/message-reader.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { createContentParser } from '../../src/content/parser.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { AccountConfig, EngineTimings } from '../../src/domain/types.ts';
import { createImapProvider } from '../../src/providers/imap/provider.ts';
import { createStaticSecurityAnalyzer } from '../../src/security/analyzer.ts';
import { insertAccount } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { MailStore } from '../../src/storage/mail-store.ts';
import { IS_VISIBLE } from '../../src/storage/visibility.ts';
import { Writer } from '../../src/storage/writer.ts';
import { backoffDelay, statusAfterFailure, statusAfterSuccess } from '../../src/sync/backoff.ts';
import { contentKey } from '../../src/sync/content-key.ts';
import { runSyncCycle } from '../../src/sync/cycle.ts';
import type { SyncCheckpoint } from '../../src/sync/ports.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer, type Fault } from '../support/fake-imap.ts';
import { FakeClock } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';

const pair = selfSignedCert();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function setup(t: test.TestContext, options: { mailboxes?: string[]; timings?: EngineTimings } = {}) {
  const server = await FakeImapServer.start({ security: 'tls', ...pair });
  const db = openDatabase(prepareHome(join(tempDir(t), 'home')), 'readwrite');
  const parser = createContentParser();
  t.after(async () => { await parser.close(); db.close(); await server.stop(); });
  const clock = new FakeClock();
  const account: AccountConfig = {
    id: 'a', generation: 'g', credentialRef: 'r', label: 'A', provider: 'imap', address: 'user@example.test', host: server.host, port: server.port, tlsMode: 'tls', trustedCertPem: pair.cert,
    username: server.user, pollSeconds: 120, trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
  };
  db.exec("INSERT INTO credential_refs VALUES ('r', 'imap', 'active', 0)");
  insertAccount(db, account, options.mailboxes ?? ['INBOX'], clock.now().getTime());
  const hook = { at: (_name: SyncCheckpoint): void | Promise<void> => {} };
  const deps = {
    store: new MailStore(db, new Writer(db, () => {})), now: () => clock.now(), checkpoint: async (name: SyncCheckpoint) => { await hook.at(name); },
    ...createMessageReader(parser, createStaticSecurityAnalyzer()),
  };
  const provider = createImapProvider(options.timings);
  const cycle = (signal = new AbortController().signal) => runSyncCycle(deps, provider, account, new Secret(server.password), { signal });
  const subjects = (where = '1') => db.prepare(`SELECT subject FROM messages m WHERE ${where} ORDER BY id`).all().map((r) => String(r['subject']));
  const add = (subject: string, ago = 0, box = server.inbox) => box.append(mail({ subject, text: subject }), { internalDate: new Date(clock.now().getTime() - ago) });
  const count = (sql: string) => Number(Object.values(db.prepare(sql).get()!)[0]);
  return { server, db, clock, hook, cycle, subjects, add, count };
}

test('content keys', () => {
  const at = new Date(5);
  assert.notEqual(contentKey(Buffer.from('a'), true, { size: 1, receivedAt: at }), contentKey(Buffer.from('a'), false, { size: 1, receivedAt: at }));
  assert.notEqual(contentKey(Buffer.from('a'), false, { size: 1, receivedAt: at }), contentKey(Buffer.from('a'), false, { size: 2, receivedAt: at }));
  assert.equal(contentKey(Buffer.from('a'), true, { size: 1, receivedAt: at }), contentKey(Buffer.from('a'), true, { size: 1, receivedAt: new Date(6) }));
});

test('backoff grows to its cap, uncoded refusals count separately', () => {
  assert.deepEqual([1, 2, 3, 20, 5000].map((n) => backoffDelay(n, 1)), [30_000, 60_000, 120_000, 1_800_000, 1_800_000]);
  const network = { code: 'network_error', uncodedLoginRefusal: false } as const;
  const uncoded = { code: 'auth_failed', uncodedLoginRefusal: true } as const;
  let s = statusAfterFailure(statusAfterSuccess(1), network, 10, 0.5);
  assert.deepEqual(s, { state: 'backoff', errorCode: 'network_error', failures: 1, nextAttemptAt: 15_010, lastSuccessAt: 1 });
  s = statusAfterFailure(statusAfterFailure(s, network, 0, 0), uncoded, 0, 0);
  assert.deepEqual([s.state, s.failures], ['backoff', 1]);
  s = statusAfterFailure(statusAfterFailure(s, uncoded, 0, 0), uncoded, 0, 0);
  assert.deepEqual([s.state, s.nextAttemptAt], ['auth_failed', null]);
  assert.equal(statusAfterFailure(statusAfterSuccess(1), { code: 'auth_failed', uncodedLoginRefusal: false }, 0, 0).state, 'auth_failed');
  assert.equal(statusAfterFailure(statusAfterSuccess(1), { code: 'credential_unavailable', uncodedLoginRefusal: false }, 0, 0).state, 'credential_unavailable');
});

test('the first sync is bounded, later mail is live', async (t) => {
  const { db, server, clock, cycle, subjects, add, hook } = await setup(t);
  add('too old', 20 * DAY);
  add('old', 10 * DAY);
  add('recent', HOUR);
  let arrived = false;
  hook.at = (name) => { if (name === 'sync.before_commit' && !arrived) { arrived = true; add('meanwhile'); } };
  assert.deepEqual(await cycle(), { stored: 3, more: false });
  assert.deepEqual(subjects(), ['old', 'recent', 'meanwhile']);
  assert.deepEqual(subjects("origin = 'live'"), ['meanwhile']);
  assert.deepEqual(await cycle(), { stored: 0, more: false });
  const next = add('next');
  await cycle();
  assert.deepEqual(subjects("origin = 'live'"), ['meanwhile', 'next']);
  assert.equal(db.prepare('SELECT last_uid FROM mailbox_epochs').get()!['last_uid'], next.uid);
  assert.equal(server.count('SELECT'), 0);
  assert.equal(db.prepare('SELECT last_success_at FROM mailboxes').get()!['last_success_at'], clock.now().getTime());
});

test('a crash at any checkpoint resumes with the same result', async (t) => {
  for (const point of ['sync.before_commit', 'sync.after_commit', 'sync.epoch_activated'] as const) {
    const { cycle, subjects, add, hook, count } = await setup(t);
    for (let i = 0; i < 30; i += 1) add(`m${i}`, HOUR);
    hook.at = (name) => { if (name === point) throw new Error('crash'); };
    await assert.rejects(cycle(), /crash/);
    hook.at = () => {};
    await cycle();
    assert.deepEqual(subjects(), Array.from({ length: 30 }, (_, i) => `m${i}`), point);
    assert.equal(count('SELECT count(*) FROM message_locations'), 30);
    assert.equal(count("SELECT count(*) FROM messages WHERE origin = 'backfill'"), 30);
  }
});

test('drops and omitted answers lose nothing', async (t) => {
  const { server, cycle, subjects, add } = await setup(t);
  await cycle();
  for (let i = 1; i <= 5; i += 1) add(`m${i}`);
  server.fault = (c) => (c.name === 'UID FETCH' && c.args.startsWith('3 ') && c.args.includes('BODY') ? { kind: 'cut', bytes: 100 } : undefined);
  await assert.rejects(cycle(), { code: 'network_error' });
  assert.deepEqual(subjects(), ['m1', 'm2']);
  server.fault = (c) => (c.name === 'UID FETCH' && !c.args.includes('BODY') ? { kind: 'omit', uids: [4] } : undefined);
  await assert.rejects(cycle(), { code: 'protocol_error' });
  assert.deepEqual(subjects(), ['m1', 'm2', 'm3']);
  let first = true;
  server.fault = (c) => { if (c.name === 'UID FETCH' && c.args.startsWith('4 ') && c.args.includes('BODY') && first) { first = false; return { kind: 'omit', uids: [4] }; } return undefined; };
  await cycle();
  assert.deepEqual(subjects(), ['m1', 'm2', 'm3', 'm4', 'm5']);
});

test('a message that disappears between search and fetch is skipped', async (t) => {
  const { server, cycle, subjects, add } = await setup(t);
  await cycle();
  add('one'); add('gone'); add('three');
  server.fault = (c) => { if (c.name === 'UID FETCH') server.inbox.remove(2); return undefined; };
  await cycle();
  assert.deepEqual(subjects(), ['one', 'three']);
});

test('a poison message becomes a placeholder after counted failures; stops do not count', async (t) => {
  const { server, cycle, subjects, add, count } = await setup(t);
  await cycle();
  add('one'); add('poison'); add('three');
  const poison = () => { server.fault = (c) => (c.name === 'UID FETCH' && c.args.startsWith('2 ') && c.args.includes('BODY') ? { kind: 'drop' } : undefined); };
  // Stopped from outside while fetching: never counted.
  for (let i = 0; i < 5; i += 1) {
    const stop = new AbortController();
    server.fault = (c) => { if (c.name === 'UID FETCH' && c.args.startsWith('2 ') && c.args.includes('BODY')) { stop.abort(); return { kind: 'hang' }; } return undefined; };
    await assert.rejects(cycle(stop.signal));
  }
  assert.equal(count('SELECT count(*) FROM uid_failures'), 0);
  poison();
  for (let i = 0; i < 4; i += 1) await assert.rejects(cycle(), { code: 'network_error' });
  assert.deepEqual(subjects(), ['one']);
  await cycle();
  assert.deepEqual(subjects(), ['one', '', 'three']);
  assert.equal(count("SELECT count(*) FROM messages WHERE parse_status = 'failed'"), 1);
});

test('a new UIDVALIDITY keeps known mail visible and recognizes it', async (t) => {
  const { server, clock, cycle, subjects, add, hook, count } = await setup(t);
  add('old', 13 * DAY); add('a', HOUR); add('b', HOUR);
  await cycle();
  await clock.advance(3 * DAY);
  server.inbox.resetUids(2000);
  add('new', HOUR);
  hook.at = (name) => { if (name === 'sync.after_commit') { assert.deepEqual(subjects(IS_VISIBLE).slice(0, 3), ['old', 'a', 'b']); throw new Error('crash'); } };
  await assert.rejects(cycle(), /crash/);
  // It changes again before the first rebuild has ended.
  server.inbox.resetUids(3000);
  await assert.rejects(cycle(), /crash/);
  hook.at = () => {};
  await cycle();
  assert.deepEqual(subjects(), ['old', 'a', 'b', 'new']);
  assert.deepEqual(subjects(IS_VISIBLE), ['old', 'a', 'b', 'new']);
  assert.deepEqual(subjects("origin = 'live'"), ['new']);
  assert.equal(count('SELECT count(*) FROM mailbox_epochs'), 1);
});

test('delete, move, flags and reappearance', async (t) => {
  const { server, cycle, subjects, add, count } = await setup(t, { mailboxes: ['INBOX', 'Archive'] });
  const archive = server.mailbox('Archive');
  const [a, b] = [add('a'), add('b')];
  add('c');
  await cycle();
  server.inbox.moveTo(a.uid, archive);
  const gone = server.inbox.remove(b.uid)!;
  server.inbox.messages[0]!.flags.add('\\Seen');
  await cycle();
  assert.deepEqual(subjects(IS_VISIBLE), ['a', 'c']);
  assert.equal(count('SELECT count(*) FROM messages'), 3);
  assert.equal(count('SELECT seen FROM message_locations WHERE uid = 3'), 1);
  server.inbox.messages.push(gone);
  await cycle();
  assert.deepEqual(subjects(IS_VISIBLE), ['a', 'b', 'c']);
  server.inbox.messages.length = 0;
  await cycle();
  assert.deepEqual(subjects(IS_VISIBLE), ['a']);
});

test('a bad search or missing rows hide nothing; a missing mailbox stops nobody', async (t) => {
  const { server, cycle, subjects, add, db } = await setup(t, { mailboxes: ['Missing', 'INBOX'] });
  add('a'); add('b');
  await cycle();
  assert.deepEqual(db.prepare('SELECT error_code FROM mailboxes ORDER BY id').all().map((r) => r['error_code']), ['mailbox_missing', null]);
  const reconcile = (c: { name: string; args: string }) => c.name === 'UID SEARCH' && /1:2\b/.test(c.args);
  const faults: Fault[] = [{ kind: 'reply', tagged: 'NO busy' }, { kind: 'omit', uids: [1, 2], code: 'MESSAGELIMIT 1 2' }, { kind: 'drop' }];
  for (const fault of faults) {
    server.fault = (c) => (reconcile(c) || (fault.kind === 'omit' && c.name === 'UID SEARCH' && !c.args.includes('*')) ? fault : undefined);
    await assert.rejects(cycle());
    assert.deepEqual(subjects(IS_VISIBLE), ['a', 'b'], fault.kind);
  }
  server.fault = (c) => (c.name === 'UID FETCH' ? { kind: 'omit', uids: [1] } : undefined);
  await cycle();
  assert.deepEqual(subjects(IS_VISIBLE), ['a', 'b']);
  server.inbox.remove(1);
  server.fault = (c) => (c.name === 'UID FETCH' ? { kind: 'drop' } : undefined);
  await assert.rejects(cycle());
  assert.deepEqual(subjects(IS_VISIBLE), ['b'], 'the complete search counts although the flags failed');
});
