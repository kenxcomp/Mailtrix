import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { createEngine, type Engine, type EngineCheckpoint, type EngineDeps } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { Secret } from '../../src/domain/secret.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeClock, MemoryCredentialStore, MockHttpServer, RecordingNotifier } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { eventually, tempDir } from '../support/system.ts';

const pair = selfSignedCert();
const MINUTE = 60_000;

async function setup(t: test.TestContext) {
  const home = join(tempDir(t), 'home');
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const notifier = new RecordingNotifier();
  const services = createServices({ home, clock, credentials });
  const engines: Engine[] = [];
  const servers: FakeImapServer[] = [];
  t.after(async () => {
    for (const s of servers) s.dropAll();
    await Promise.all(engines.map((e) => e.stop()));
    services.close();
    await Promise.all(servers.map((s) => s.stop()));
  });
  const engine = async (more: Partial<EngineDeps> = {}) => {
    const created = await createEngine({ home, clock, credentials, notifier, random: () => 0.5, ...more });
    engines.push(created);
    return created;
  };
  const account = async (id = 'work') => {
    const server = await FakeImapServer.start({ security: 'tls', ...pair });
    servers.push(server);
    await services.accounts.add({
      id, address: server.user, host: server.host, port: server.port, tlsMode: 'tls', trustedCertPem: pair.cert,
      username: server.user, pollSeconds: 60, trustedAuthservIds: [], egressPolicy: 'local_only', mailboxes: ['INBOX'],
    }, new Secret(server.password));
    const send = (subject: string, options = {}) => server.inbox.append(mail({ subject, ...options }), { internalDate: clock.now() });
    return { id, server, send };
  };
  const db = () => { const d = new DatabaseSync(join(home, 'mailtrix.db'), { readOnly: true }); t.after(() => d.close()); return d; };
  const titles = () => notifier.delivered.map((n) => `${n.title}|${n.body}`);
  return { home, clock, credentials, notifier, services, engine, account, db, titles };
}

test('one pass syncs, triages and notifies, and later passes wait for the poll interval', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  a.send('old mail');
  const engine = await s.engine();
  assert.deepEqual(await engine.runOnce(), { accounts: [{ accountId: a.id, ok: true, errorCode: null, stored: 1 }] });
  assert.equal(s.notifier.delivered.length, 0);
  a.send('hello there');
  assert.deepEqual(await engine.runOnce(), { accounts: [] });
  await s.clock.advance(MINUTE);
  assert.equal((await engine.runOnce()).accounts[0]?.stored, 1);
  assert.equal(s.notifier.delivered.length, 1);
  assert.match(s.titles()[0]!, /hello there/);
  await engine.stop();
  await engine.stop();
  await assert.rejects(engine.runOnce(), { code: 'conflict' });
});

test('after a crash at any point a new engine ends in the same state', async (t) => {
  const points: EngineCheckpoint[] = ['sync.before_commit', 'sync.after_commit', 'sync.epoch_activated', 'triage.started', 'triage.before_commit', 'triage.after_commit', 'notify.claimed', 'notify.delivered'];
  await Promise.all(points.map((point) => t.test(point, async (t) => {
    const s = await setup(t);
    const a = await s.account();
    if (point !== 'sync.epoch_activated') { const first = await s.engine(); await first.runOnce(); await first.stop(); a.send('one'); }
    const crash = new Error('crash');
    let crashed = 0;
    const doomed = await s.engine({ checkpoint: (name) => { if (name === point) { crashed += 1; throw crash; } } });
    await assert.rejects(doomed.runOnce({ force: true }), crash);
    await assert.rejects(doomed.runOnce(), crash);
    assert.equal(crashed, 1);
    if (point === 'sync.epoch_activated') a.send('one');
    const before = s.notifier.delivered.length;
    const engine = await s.engine();
    await engine.runOnce({ force: true });
    await engine.runOnce({ force: true });
    const row = s.db().prepare(`SELECT (SELECT count(*) FROM messages) messages, (SELECT count(*) FROM triage_results) triaged,
      (SELECT group_concat(state) FROM notifications) states`).get()!;
    assert.deepEqual({ ...row }, { messages: 1, triaged: 1, states: 'sent' });
    assert.equal(s.notifier.delivered.length - before, 1);
    assert.equal(before, point === 'notify.delivered' ? 1 : 0);
  })));
});

test('refused logins stop until the password changes and are announced once', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  a.server.password = 'changed';
  const engine = await s.engine();
  assert.equal((await engine.runOnce()).accounts[0]?.errorCode, 'auth_failed');
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'auth_failed');
  assert.equal(a.server.connections, 1);
  assert.equal(s.notifier.delivered.length, 1);
  await s.services.accounts.setPassword(a.id, new Secret('changed'));
  assert.equal((await engine.runOnce()).accounts[0]?.ok, true);
});

test('a new generation takes over the claimed job of its account only', async (t) => {
  for (const change of ['password', 'resume'] as const) {
    const s = await setup(t);
    const model = await MockHttpServer.start();
    t.after(() => model.stop());
    await s.services.llm.add({ id: 'm', provider: 'openai-compatible', baseUrl: `${model.url}/v1`, model: 'm', runsLocally: true }, null);
    const [a, other] = [await s.account('changed'), await s.account('other')];
    for (const { id } of [a, other]) s.services.llm.assign(id, 'm');
    const engine = await s.engine({ timings: { shutdownMs: 50 } });
    await engine.runOnce();
    a.send('one'); other.send('two');
    model.reply = () => 'hang';
    const interrupted = engine.runOnce({ force: true });
    await eventually(() => model.requests.length === 2);
    model.reply = () => ({ body: JSON.stringify({ choices: [{ message: { content: '{"category":"work","severity":"important","summary":"s","reason":"r"}' } }] }) });
    if (change === 'password') await s.services.accounts.setPassword(a.id, new Secret(a.server.password));
    else s.services.accounts.resume(a.id);
    await engine.runOnce({ force: true });
    const jobs = s.db().prepare('SELECT m.account_id id, j.state FROM triage_jobs j JOIN messages m ON m.id = j.message_id ORDER BY id').all().map((r) => ({ ...r }));
    assert.deepEqual(jobs, [{ id: 'changed', state: 'done' }, { id: 'other', state: 'running' }], change);
    assert.equal(s.notifier.delivered.length, 1);
    await engine.stop();
    await interrupted.catch(() => {});
  }
});

test('a delivery in flight during a generation change is repeated once at most', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  const engine = await s.engine({ timings: { shutdownMs: 50 } });
  await engine.runOnce();
  a.send('one'); a.send('two');
  const answers: ((value: 'sent') => void)[] = [];
  s.notifier.outcome = () => new Promise((resolve) => { answers.push(resolve); });
  const rows = () => s.db().prepare('SELECT state, reason, crash_retried FROM notifications ORDER BY id').all().map((r) => Object.values(r).join(':'));
  const runs = [engine.runOnce({ force: true })];
  for (const delivered of [1, 2]) {
    await eventually(() => s.notifier.delivered.length === delivered);
    s.services.accounts.resume(a.id);
    // The old channel call ends late. It must change nothing any more.
    setTimeout(() => answers[delivered - 1]!('sent'), 20);
    if (delivered === 2) s.notifier.outcome = () => 'sent';
    runs.push(engine.runOnce({ force: true }));
  }
  await runs.at(-1);
  assert.deepEqual(s.notifier.delivered.map((n) => /one|two/.exec(n.body)?.[0]), ['one', 'one', 'two']);
  assert.deepEqual(rows(), ['failed:crash_exhausted:1', 'sent::0']);
  await Promise.allSettled(runs);
});

test('an unavailable keychain and network failures back off, a missing item waits for the user', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  const engine = await s.engine();
  s.credentials.unavailable = true;
  assert.equal((await engine.runOnce()).accounts[0]?.errorCode, 'credential_unavailable');
  s.credentials.unavailable = false;
  assert.deepEqual((await engine.runOnce()).accounts, []);
  await s.clock.advance(15_000);
  a.server.fault = (c) => (c.name === 'EXAMINE' ? { kind: 'drop' } : undefined);
  assert.equal((await engine.runOnce()).accounts[0]?.ok, false);
  a.server.fault = () => undefined;
  await s.clock.advance(29_000);
  assert.deepEqual((await engine.runOnce()).accounts, []);
  await s.clock.advance(1_000);
  assert.equal((await engine.runOnce()).accounts[0]?.ok, true);
  s.credentials.items.clear();
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.errorCode, 'credential_missing');
  assert.equal(s.notifier.delivered.length, 1);
});

test('the scheduler polls, picks up new accounts and drops removed ones', async (t) => {
  const s = await setup(t);
  const a = await s.account('one');
  const engine = await s.engine();
  await engine.start();
  await eventually(() => a.server.count('LOGOUT') === 1);
  a.send('live one');
  await s.clock.advance(MINUTE);
  await eventually(() => s.notifier.delivered.length === 1);
  const b = await s.account('two');
  await s.clock.advance(5_000);
  await eventually(() => b.server.count('LOGOUT') === 1);
  // Paused in the middle of a cycle, then removed.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  a.server.fault = (c) => (c.name === 'EXAMINE' ? { kind: 'wait', until: gate } : undefined);
  const examined = a.server.count('EXAMINE');
  await s.clock.advance(MINUTE);
  await eventually(() => a.server.count('EXAMINE') > examined);
  await s.services.accounts.remove(a.id);
  await s.clock.advance(5_000);
  await eventually(() => a.server.openConnections === 0);
  release();
  const { connections } = a.server;
  await s.clock.advance(5 * MINUTE);
  assert.equal(a.server.connections, connections);
  assert.equal(s.db().prepare('SELECT count(*) n FROM account_status WHERE account_id = ?').get(a.id)?.['n'], 0);
});

test('a wake from sleep drops the session and syncs at once', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  const engine = await s.engine();
  await engine.start();
  await eventually(() => a.server.count('LOGOUT') === 1);
  let hang = true;
  a.server.fault = (c) => (hang && c.name === 'EXAMINE' ? { kind: 'hang' } : undefined);
  await s.clock.advance(MINUTE);
  await eventually(() => a.server.count('EXAMINE') === 3);
  hang = false;
  a.send('sent while asleep');
  await s.clock.jump(3 * MINUTE);
  await eventually(() => s.notifier.delivered.length === 1);
  // A backoff caused by the network is cleared too.
  a.server.fault = (c) => (c.name === 'EXAMINE' ? { kind: 'drop' } : undefined);
  const state = () => s.db().prepare('SELECT state FROM account_status').get()?.['state'];
  await s.clock.advance(MINUTE);
  await eventually(() => state() === 'backoff');
  a.server.fault = () => undefined;
  await s.clock.jump(3 * MINUTE);
  await eventually(() => state() === 'ok');
});

test('stuck accounts and a stuck model do not delay a healthy account', async (t) => {
  const s = await setup(t);
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  model.reply = () => 'hang';
  await s.services.llm.add({ id: 'shared', provider: 'openai-compatible', baseUrl: `${model.url}/v1`, model: 'm', runsLocally: true, dailyLimit: 10 }, new Secret('k'));
  const stuck = await Promise.all([1, 2, 3].map((n) => s.account(`stuck${n}`)));
  const slow = await s.account('slow');
  const healthy = await s.account('healthy');
  await s.services.llm.assign(slow.id, 'shared');
  const engine = await s.engine({ timings: { shutdownMs: 100 } });
  await engine.start();
  await eventually(() => [healthy, slow].every((a) => a.server.count('LOGOUT') === 1));
  for (const a of stuck) { await eventually(() => a.server.count('LOGOUT') === 1); a.server.fault = () => ({ kind: 'hang' }); }
  slow.send('for the model');
  await s.clock.advance(MINUTE);
  await eventually(() => model.requests.length === 1);
  healthy.send('for me');
  slow.send('still synced');
  await s.clock.advance(MINUTE);
  await eventually(() => s.notifier.delivered.length === 1);
  assert.match(s.titles()[0]!, /for me/);
  await eventually(() => s.db().prepare('SELECT count(*) n FROM messages').get()?.['n'] === 3);
  const before = performance.now();
  await engine.stop();
  assert.ok(performance.now() - before < 2_000);
  // The interrupted job is still there and does not count as a crash.
  assert.deepEqual({ ...s.db().prepare("SELECT count(*) n, max(starts) starts FROM triage_jobs WHERE state <> 'done'").get()! }, { n: 2, starts: 0 });
});

test('a policy change stops the attempts authorized after it', async (t) => {
  const s = await setup(t);
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  await s.services.llm.add({ id: 'cloud', provider: 'openai-compatible', baseUrl: `${model.url}/v1`, model: 'm' }, new Secret('k'));
  const a = await s.account();
  s.services.llm.assign(a.id, 'cloud');
  s.services.accounts.setPolicy(a.id, 'cloud_metadata');
  const first = await s.engine();
  await first.runOnce();
  a.send('private subject', { text: 'private body' });
  // The first attempt fails. Before the retry the user withdraws the permission.
  model.reply = () => { s.services.accounts.setPolicy(a.id, 'local_only'); return { status: 503 }; };
  await first.runOnce({ force: true });
  assert.equal(model.requests.length, 1);
  assert.match(model.requests[0]!.body, /private subject/);
  assert.doesNotMatch(model.requests[0]!.body, /private body/);
  const db = s.db();
  assert.equal(db.prepare('SELECT fallback_reason FROM triage_results').get()?.['fallback_reason'], 'egress_denied');
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE event = 'llm.request'").get()?.['n'], 1);
});

test('a storm ends in one summary, also after a crash', async (t) => {
  const s = await setup(t);
  const a = await s.account();
  const first = await s.engine();
  await first.runOnce();
  await first.stop();
  for (let i = 0; i < 14; i += 1) a.send(`mail ${i}`);
  let suppressed = 0;
  const doomed = await s.engine({ checkpoint: (name) => { if (name === 'notify.suppressed' && ++suppressed === 2) throw new Error('crash'); } });
  await assert.rejects(doomed.runOnce({ force: true }), /crash/);
  const engine = await s.engine();
  await engine.runOnce({ force: true });
  await s.clock.advance(10 * MINUTE);
  await engine.runOnce();
  await engine.runOnce({ force: true });
  assert.deepEqual(Object.entries(Object.groupBy(s.notifier.delivered, (n) => n.kind)).map(([k, v]) => [k, v!.length]), [['message', 10], ['storm', 1]]);
  assert.match(s.titles().at(-1)!, /\b4\b/);
});

test('one pass ends although other accounts hang', async (t) => {
  const s = await setup(t);
  const stuck = await Promise.all([1, 2, 3, 4, 5].map((n) => s.account(`stuck${n}`)));
  for (const a of stuck) a.server.silent = true;
  const healthy = await s.account('healthy');
  healthy.send('x');
  const engine = await s.engine({ timings: { greetingTimeoutMs: 300 } });
  const { accounts } = await engine.runOnce();
  assert.equal(accounts.find((a) => a.accountId === 'healthy')?.stored, 1);
  assert.deepEqual(accounts.filter((a) => !a.ok).map((a) => a.errorCode), Array(5).fill('timeout'));
});
