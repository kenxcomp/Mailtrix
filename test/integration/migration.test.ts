import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { runDaemon, syncOnce } from '../../src/daemon/run.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { SCHEMA_VERSION } from '../../src/storage/migrations/index.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { createPhase1Home } from '../support/phase1-home.ts';
import { childEnv, CLI_ENTRY, eventually, tempDir } from '../support/system.ts';
import { bounded, cycle, mailboxServer, sourceFetch } from './harness.ts';
import { mcp } from './mcp-client.ts';

async function fixture(t: Parameters<typeof tempDir>[0]) {
  const root = tempDir(t);
  const home = join(root, 'home');
  const { server, cert } = await mailboxServer(t);
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const notifier = new RecordingNotifier();
  const previous = createPhase1Home(home, server, cert.cert, clock.now(), credentials);
  const backup = join(home, 'mailtrix.v1.backup.db');
  return { root, home, server, cert, clock, credentials, notifier, previous, backup };
}

test('MIG-01 preserves Phase 1 rows and delivers only outstanding work with the old cooldown', bounded, async (t) => {
  const r = await fixture(t);
  const db = openDatabase(r.home, 'readwrite');
  t.after(() => db.close());
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const table of ['accounts', 'messages', 'rules', 'mailbox_epochs', 'audit_log']) {
    const old = r.previous.tables[table]!;
    const keys = Object.keys(old[0]!);
    assert.deepEqual(db.prepare(`SELECT ${keys.join(', ')} FROM ${table} ORDER BY id`).all().map((row) => ({ ...row })), old);
  }
  assert.deepEqual(db.prepare('SELECT channel, count(*) AS count FROM notifications GROUP BY channel').all().map((row) => ({ ...row })), [
    { channel: 'native', count: 5 },
  ]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'phase'").get()?.n, 7);
  assert.throws(() => db.exec('DELETE FROM audit_log'));
  const engine = await createEngine(r);
  t.after(() => engine.stop());
  await cycle(engine);
  assert.equal(r.server.commands.filter(sourceFetch).length, 0);
  assert.deepEqual(r.notifier.delivered.map(({ kind }) => kind).sort(), ['message', 'system']);
  r.server.inbox.append(mail({ subject: 'reply during cooldown', references: ['<p1-delivered@example.test>'] }), { internalDate: r.clock.now() });
  await cycle(engine);
  assert.equal(r.notifier.delivered.length, 2);
  assert.deepEqual(db.prepare("SELECT n.state, n.reason FROM notifications n JOIN messages m ON m.id=n.message_id WHERE m.subject='reply during cooldown'").all().map((row) => ({ ...row })), [
    { state: 'suppressed', reason: 'thread_cooldown' },
  ]);
  const services = createServices(r);
  t.after(() => services.close());
  await services.accounts.remove('primary');
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'phase'").get()?.n, 0);
});

test('MIG-02 an interrupted upgrade rolls back and its private Phase 1 backup remains usable', bounded, async (t) => {
  const r = await fixture(t);
  const crash = new Error('migration checkpoint');
  assert.throws(() => openDatabase(r.home, 'readwrite', undefined, {
    now: () => r.clock.now(), checkpoint(name) { if (name === 'upgrade.before_commit') throw crash; },
  }).close(), (error) => error === crash);
  const old = r.previous.connect();
  t.after(() => old.close());
  assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 1);
  assert.deepEqual(old.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(statSync(r.backup).mode & 0o777, 0o600);
  const backup = new DatabaseSync(r.backup, { readOnly: true });
  t.after(() => backup.close());
  assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 1);
  assert.equal(backup.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'phase'").get()?.n, 7);
  const upgraded = openDatabase(r.home, 'readwrite');
  t.after(() => upgraded.close());
  assert.equal(upgraded.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
});

test('MIG-02 removal outside the backup preserves it, while a crash before deleting a Phase 1 account costs only the backup', bounded, async (t) => {
  const r = await fixture(t);
  const crash = new Error('account checkpoint');
  const services = createServices({ ...r, checkpoint(name) { if (name === 'account.backup_deleted') throw crash; } });
  t.after(() => services.close());
  assert.ok(existsSync(r.backup));
  await services.accounts.add({ id: 'new', address: 'new@example.test', host: r.server.host, port: r.server.port,
    tlsMode: 'tls', username: r.server.user, trustedCertPem: r.cert.cert }, new Secret(r.server.password));
  await services.accounts.remove('new');
  assert.ok(existsSync(r.backup));
  await assert.rejects(services.accounts.remove('primary'), (error) => error === crash);
  assert.equal(existsSync(r.backup), false);
  assert.ok(services.accounts.list().some(({ id }) => id === 'primary'));
});

test('MIG-03 MCP declines an older schema without changing the file set or database bytes', bounded, async (t) => {
  const r = await fixture(t);
  const snapshot = () => Object.fromEntries(readdirSync(r.home).sort().map((name) => [name, createHash('sha256').update(readFileSync(join(r.home, name))).digest('hex')]));
  const before = snapshot();
  const client = await mcp(t, {
    MAILTRIX_HOME: r.home, MAILTRIX_NOTIFIER: 'none', MAILTRIX_KEYCHAIN: join(r.root, 'absent-keychain'),
    MAILTRIX_LAUNCH_AGENTS_DIR: join(r.root, 'agents'),
  });
  const result = await client.raw('list_accounts', {});
  assert.equal(result.failed, true);
  assert.equal((result.data as { error?: { code?: string } }).error?.code, 'schema_not_ready');
  assert.deepEqual(snapshot(), before);
});

test('MIG-02 the upgrade holds off a Phase 1 writer from backup through commit', bounded, async (t) => {
  const r = await fixture(t);
  const legacy = r.previous.connect();
  t.after(() => legacy.close());
  legacy.exec('PRAGMA busy_timeout=0');
  let verified = false;
  const db = openDatabase(r.home, 'readwrite', undefined, {
    checkpoint(name) {
      if (name !== 'upgrade.backup_written') return;
      assert.ok(existsSync(r.backup));
      assert.throws(() => legacy.exec("INSERT INTO preferences(text) VALUES('racing writer')"), (error: unknown) =>
        (error as { errcode?: number }).errcode === 5);
      verified = true;
    },
  });
  t.after(() => db.close());
  assert.ok(verified);
  assert.equal(db.prepare("SELECT count(*) AS n FROM preferences WHERE text='racing writer'").get()?.n, 0);
});

test('MIG-02 a post-upgrade legacy removal invalidates the backup even when an id is reused', bounded, async (t) => {
  const r = await fixture(t);
  const legacy = r.previous.connect();
  t.after(() => legacy.close());
  const db = openDatabase(r.home, 'readwrite');
  db.close();
  assert.ok(existsSync(r.backup));
  legacy.exec(`BEGIN IMMEDIATE;
    CREATE TEMP TABLE previous_account AS SELECT * FROM accounts WHERE id='revoked';
    DELETE FROM accounts WHERE id='revoked';
    INSERT INTO audit_log (at, actor, event, account_id, detail_json)
      VALUES (100, 'cli', 'account.removed', 'revoked', '{}');
    INSERT INTO accounts SELECT * FROM previous_account;
    COMMIT;`);
  openDatabase(r.home, 'readwrite').close();
  assert.equal(existsSync(r.backup), false);
});

test('MIG-02 daemon removes the backup after fourteen days on the injected clock', bounded, async (t) => {
  const r = await fixture(t);
  openDatabase(r.home, 'readwrite', undefined, { now: () => r.clock.now() }).close();
  assert.ok(existsSync(r.backup));
  utimesSync(r.backup, r.clock.now(), r.clock.now());
  await r.clock.advance(13 * 86400_000);
  await syncOnce(r);
  assert.ok(existsSync(r.backup));
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  const daemon = runDaemon({ ...r, logger: { log(_level, event) { if (event === 'daemon.started') started.resolve(); } } }, abort.signal);
  void daemon.catch(() => {});
  try {
    // The time has to pass for the running daemon, not before it opens the home.
    await Promise.race([started.promise, daemon.then(() => assert.fail('daemon exited unexpectedly'))]);
    await r.clock.advance(2 * 86400_000);
    await Promise.race([eventually(() => !existsSync(r.backup)), daemon.then(() => assert.fail('daemon exited unexpectedly'))]);
  } finally {
    abort.abort();
    await daemon;
  }
});

test('MIG-03 an older daemon lock blocks upgrade, and the next daemon upgrades under its own lock', bounded, async (t) => {
  const r = await fixture(t);
  const lock = new DatabaseSync(join(r.home, 'daemon.lock.db'), { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.throws(() => openDatabase(r.home, 'readwrite', undefined, { lockWaitMs: 50 }).close(), { code: 'daemon_running' });
    assert.equal(existsSync(r.backup), false);
    const old = r.previous.connect();
    try { assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 1); }
    finally { old.close(); }
  } finally { lock.close(); }
  const report = await syncOnce(r);
  assert.ok(report.accounts.some(({ accountId, ok }) => accountId === 'primary' && ok));
  const upgraded = openDatabase(r.home, 'readonly');
  try { assert.equal(upgraded.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION); }
  finally { upgraded.close(); }
  assert.ok(existsSync(r.backup));
});

test('MIG-03 a daemon starting inside the upgrade lock cannot use the database', bounded, async (t) => {
  const r = await fixture(t);
  let competing: Promise<void> | undefined;
  const abort = new AbortController();
  const db = openDatabase(r.home, 'readwrite', undefined, {
    checkpoint(name) {
      if (name !== 'upgrade.backup_written') return;
      competing = runDaemon(r, abort.signal);
      void competing.catch(() => {});
    },
  });
  t.after(() => db.close());
  abort.abort();
  assert.ok(competing);
  await assert.rejects(competing, { code: 'daemon_running' });
  assert.equal(r.server.commands.length, 0);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
});

test('MIG-02 concurrent upgraders observe one private backup and a usable upgraded database', bounded, async (t) => {
  const r = await fixture(t);
  const entered = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { openDatabase } = await import(workerData.module);
      const ready = new Int32Array(workerData.entered);
      Atomics.store(ready, 0, 1);
      Atomics.notify(ready, 0);
      const db = openDatabase(workerData.home, 'readwrite');
      try { parentPort.postMessage(db.prepare('PRAGMA user_version').get().user_version); }
      finally { db.close(); }
    })().catch((error) => parentPort.postMessage({ code: error.code }));
  `, { eval: true, workerData: { module: new URL('../../src/storage/database.ts', import.meta.url).href, home: r.home, entered: entered.buffer } });
  t.after(async () => { await worker.terminate(); });
  const result = new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  void result.catch(() => {});
  const db = openDatabase(r.home, 'readwrite', undefined, {
    checkpoint(name) {
      if (name === 'upgrade.backup_written') assert.notEqual(Atomics.wait(entered, 0, 0, 250), 'timed-out');
    },
  });
  t.after(() => db.close());
  assert.equal(await result, SCHEMA_VERSION);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
  assert.equal(statSync(r.backup).mode & 0o777, 0o600);
  const backup = new DatabaseSync(r.backup, { readOnly: true });
  try { assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 1); }
  finally { backup.close(); }
});

test('MIG-03 a real CLI writer waits for the old daemon lock and upgrades when it is released', bounded, async (t) => {
  const r = await fixture(t);
  const lock = new DatabaseSync(join(r.home, 'daemon.lock.db'), { timeout: 0 });
  lock.exec('BEGIN EXCLUSIVE');
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      lock.close();
    }
  };
  t.after(release);
  const preload = 'process.send("ready");';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    CLI_ENTRY, 'pref', 'add', 'after legacy lock', '--json'], {
    env: childEnv({ MAILTRIX_HOME: r.home, MAILTRIX_KEYCHAIN: join(r.root, 'absent-keychain'),
      MAILTRIX_NOTIFIER: 'none', MAILTRIX_LAUNCH_AGENTS_DIR: join(r.root, 'agents') }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    timeout: 8000,
  });
  const exit = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  const ready = Promise.withResolvers<void>();
  child.once('message', () => ready.resolve());
  child.once('error', exit.reject);
  child.once('close', (code, signal) => exit.resolve({ code, signal }));
  t.after(async () => {
    release();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit.promise.catch(() => {});
  });
  const stderr: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
  child.stdout?.resume();
  try {
    await Promise.race([ready.promise, exit.promise.then(() => assert.fail('CLI exited before startup'))]);
    const waiting = await Promise.race([delay(200, true), exit.promise.then(() => false)]);
    assert.equal(waiting, true, stderr.join(''));
    assert.equal(existsSync(r.backup), false);
    const old = r.previous.connect();
    try {
      assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 1);
      assert.equal(old.prepare("SELECT count(*) AS n FROM preferences WHERE text='after legacy lock'").get()?.n, 0);
    } finally { old.close(); }
  } finally { release(); }
  assert.deepEqual(await exit.promise, { code: 0, signal: null }, stderr.join(''));
  const migrated = openDatabase(r.home, 'readonly');
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION);
    assert.equal(migrated.prepare("SELECT count(*) AS n FROM preferences WHERE text='after legacy lock'").get()?.n, 1);
  } finally { migrated.close(); }
});
