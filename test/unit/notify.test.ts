import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { prepareHome } from '../../src/app/paths.ts';
import { unreadableMessage } from '../../src/content/message.ts';
import type { Severity } from '../../src/domain/contracts/enums.ts';
import { untrustedText as u } from '../../src/domain/text.ts';
import type { NotificationPayload } from '../../src/domain/types.ts';
import { createMacosNotifier, createNotifierFromEnv } from '../../src/notify/channels.ts';
import type { DeliveryPoint, NativeStore } from '../../src/notify/delivery.ts';
import { deliverDue } from '../../src/notify/dispatcher.ts';
import { formatNotification } from '../../src/notify/format.ts';
import { insertAccount, setStatus } from '../../src/storage/accounts.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { MailStore } from '../../src/storage/mail-store.ts';
import { NotificationStorage } from '../../src/storage/notification-claim.ts';
import { lastResult } from '../../src/storage/channel-store.ts';
import { insertAccountNotices, insertMessageNotifications, recoverNotifications } from '../../src/storage/notification-store.ts';
import { insertRule } from '../../src/storage/rulebook.ts';
import { Writer } from '../../src/storage/writer.ts';
import { applyRules } from '../../src/triage/rule-engine.ts';
import { FakeClock, RecordingNotifier } from '../support/fakes.ts';
import { recordingWrapper, tempDir } from '../support/system.ts';

const MINUTE = 60_000;
const payload: NotificationPayload = { id: 'x', kind: 'message', severity: 'urgent', title: '"; rm -rf', body: '$(x) `y`', sound: true, accountId: 'a', accountLabel: 'Work', createdAt: new Date(0) };

async function setup(t: test.TestContext) {
  const db = openDatabase(prepareHome(join(tempDir(t), 'home')), 'readwrite');
  t.after(() => db.close());
  const clock = new FakeClock();
  const owner = { id: 'a', generation: 'g' };
  db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('r', 'imap', 'active', 0)");
  insertAccount(db, {
    ...owner, credentialRef: 'r', label: 'Work', provider: 'imap', address: 'me@corp.test', host: 'h', port: 1, tlsMode: 'tls', trustedCertPem: null, username: 'u', pollSeconds: 120,
    trustedAuthservIds: [], egressPolicy: 'local_only', llmProfileId: null, enabled: true,
  }, ['INBOX'], 0);
  const writer = new Writer(db, () => {});
  const mail = new MailStore(db, writer);
  const epoch = await mail.startEpoch(owner, 1, { uidValidity: '1', lastUid: 0, backfillThrough: 0, since: 0 }, clock.now().getTime());
  const store = new NotificationStorage(db, writer, () => clock.now(), (rules, subject, category) => applyRules(rules, subject, category).mute);
  const channel = new RecordingNotifier();
  const hook = { at: (_n: DeliveryPoint): void => {} };
  let uid = 0;
  /** `thread` is the Message-ID that the mail answers. */
  const add = async (severity: Severity, options: { thread?: string; exempt?: boolean; seen?: boolean } = {}) => {
    uid += 1;
    await mail.commitBatch(owner, epoch, [{ uid, message: {
      contentKey: `k${uid}`, meta: { uid, size: 1, receivedAt: clock.now(), seen: options.seen ?? false, flagged: false }, inReplyTo: null, security: { level: 'none', codes: [], verifiedAuthentication: [] },
      parsed: { ...unreadableMessage(), subject: u(`s${uid}`), messageIdHeader: `<${uid}>`, references: options.thread ? [options.thread] : [] },
    } }]);
    insertMessageNotifications(db, { messageId: uid, severity, suppressed: null, stormExempt: options.exempt ?? false, now: clock.now().getTime() });
    return uid;
  };
  const alerts: NativeStore = {
    async claim() {
      const found = await store.claim(owner, 'native');
      return found?.kind === 'claimed' ? { kind: 'claimed', id: found.notification.id, channel: found.channel, payload: formatNotification(found.notification, found.channel.content) } : found;
    },
    markSent: (id) => store.markSent(owner, id), markFailed: (id) => store.markFailed(owner, id),
  };
  const deliver = (signal = new AbortController().signal) => deliverDue({ store: alerts, channel, timeoutMs: 200, checkpoint: async (n) => hook.at(n) }, signal);
  const rows = () => db.prepare('SELECT state, reason FROM notifications ORDER BY id').all().map((r) => `${r['state']}:${r['reason']}`);
  return { db, clock, owner, mail, epoch, store, channel, hook, add, deliver, rows };
}

test('text: warnings, sound and one bounded line', () => {
  const base = { id: 1, key: 'k', accountId: 'a', accountLabel: 'Work', createdAt: new Date(0), kind: 'message', subject: 'Hi\nthere', fromName: 'Bob\u202e', fromAddress: 'b@x.test', summary: 'x'.repeat(900) } as const;
  const n = formatNotification({ ...base, severity: 'urgent', level: 'high' }, 'full');
  assert.ok(n.title.startsWith('⛔️ Dangerous: Bob (b@x.test)') && n.sound);
  assert.ok(n.body.startsWith('Hi there — xxx') && n.body.length <= 240);
  assert.deepEqual([formatNotification({ ...base, severity: 'important', level: 'none' }, 'full')].map((p) => [p.title, p.sound]), [['Bob', false]]);
});

test('thread cooldown lets only a higher severity through', async (t) => {
  const { add, deliver, rows, clock, channel } = await setup(t);
  await add('important');
  await add('important', { thread: '<1>' });
  await add('urgent', { thread: '<1>' });
  await add('urgent', { thread: '<1>' });
  await add('important');
  await deliver();
  assert.deepEqual(rows(), ['sent:null', 'suppressed:thread_cooldown', 'sent:null', 'suppressed:thread_cooldown', 'sent:null']);
  await clock.advance(31 * MINUTE);
  await add('important', { thread: '<1>' });
  await deliver();
  assert.equal(channel.delivered.length, 4);
});

test('what was sent before the clock was set back holds nothing back', async (t) => {
  const { add, deliver, rows, clock } = await setup(t);
  for (let i = 0; i < 10; i += 1) await add('important');
  await deliver();
  await clock.advance(-24 * 60 * MINUTE);
  await add('important', { thread: '<1>' });
  await deliver();
  assert.equal(rows().at(-1), 'sent:null');
});

test('state is checked again before sending', async (t) => {
  const { db, add, deliver, rows, mail, owner, epoch, clock } = await setup(t);
  await add('urgent', { seen: true });
  await add('urgent');
  await add('urgent');
  await mail.applyExistence(owner, epoch.id, new Set([1, 3]), clock.now().getTime());
  insertRule(db, { name: 'm', match: { subject_contains: 's3' }, action: { mute: true } });
  await deliver();
  assert.deepEqual(rows(), ['suppressed:already_read', 'suppressed:not_visible', 'suppressed:muted']);
});

test('a storm sends one summary with the right count, also after a crash', async (t) => {
  const { add, deliver, rows, clock, channel, hook, db } = await setup(t);
  for (let i = 0; i < 13; i += 1) await add('important');
  await add('urgent', { exempt: true });
  let suppressed = 0;
  hook.at = (name) => { if (name === 'suppressed' && ++suppressed === 2) throw new Error('crash'); };
  await assert.rejects(deliver(), /crash/);
  recoverNotifications(db);
  hook.at = () => {};
  await deliver();
  assert.equal(channel.delivered.length, 11);
  assert.equal(rows().filter((r) => r === 'suppressed:storm').length, 3);
  await clock.advance(10 * MINUTE);
  await deliver();
  await deliver();
  assert.deepEqual(channel.delivered.filter((n) => n.kind === 'storm').map((n) => n.body), ['3 more messages arrived without a notification.']);
});

test('failures retry, timeouts do not, a crash retries once', async (t) => {
  const { add, deliver, rows, channel, hook, db } = await setup(t);
  await add('important');
  channel.outcome = () => { throw new Error('no'); };
  await deliver();
  assert.deepEqual([rows(), channel.delivered.length], [['failed:delivery_failed'], 3]);
  await add('important');
  channel.outcome = () => new Promise(() => {});
  await deliver();
  assert.deepEqual([rows()[1], channel.delivered.length], ['sent:null', 4]);
  await add('important');
  channel.outcome = () => 'sent';
  hook.at = (name) => { if (name === 'delivered') throw new Error('crash'); };
  for (let i = 0; i < 2; i += 1) { await assert.rejects(deliver(), /crash/); recoverNotifications(db); }
  assert.deepEqual([rows()[2], channel.delivered.length], ['failed:crash_exhausted', 6]);
  hook.at = () => {};
  await deliver();
  assert.equal(channel.delivered.length, 6);
});

test('interrupted deliveries of one account can be recovered alone', async (t) => {
  const { add, deliver, rows, hook, db } = await setup(t);
  await add('important');
  hook.at = (name) => { if (name === 'claimed') throw new Error('crash'); };
  await assert.rejects(deliver(), /crash/);
  recoverNotifications(db, 'other');
  assert.deepEqual(rows(), ['sending:null']);
  recoverNotifications(db, 'a');
  assert.deepEqual(rows(), ['pending:null']);
  await assert.rejects(deliver(), /crash/);
  recoverNotifications(db, 'other');
  assert.deepEqual(rows(), ['sending:null']);
  recoverNotifications(db, 'a');
  assert.deepEqual(rows(), ['failed:crash_exhausted']);
  assert.deepEqual({ ...lastResult(db, 'native') }, { state: 'failed', reason: 'crash_exhausted' });
});

test('a stop leaves the row for the next start', async (t) => {
  const { add, deliver, rows, channel } = await setup(t);
  await add('important');
  const stop = new AbortController();
  channel.outcome = () => { stop.abort(); return new Promise(() => {}); };
  await deliver(stop.signal);
  assert.deepEqual(rows(), ['sending:null']);
});

test('an account notice is sent once per generation and only while it is true', async (t) => {
  const { db, owner, deliver, rows, clock, channel } = await setup(t);
  const failed = { state: 'auth_failed', errorCode: 'auth_failed', failures: 1, nextAttemptAt: null, lastSuccessAt: null } as const;
  setStatus(db, 'a', failed);
  insertAccountNotices(db, owner, clock.now().getTime());
  insertAccountNotices(db, owner, clock.now().getTime());
  await deliver();
  assert.deepEqual([channel.delivered.length, channel.delivered[0]!.kind], [1, 'system']);
  insertAccountNotices(db, { id: 'a', generation: 'older' }, clock.now().getTime());
  await deliver();
  assert.deepEqual(rows(), ['sent:null', 'suppressed:obsolete']);
});

test('the macOS channel passes text only through stdin', async (t) => {
  const ok = recordingWrapper(t, '', 'exit 0');
  const deliver = (path: string, timeoutMs = 5000) => createMacosNotifier({ osascriptPath: path, timeoutMs }).deliver(payload, new AbortController().signal);
  assert.equal(await deliver(ok.path), 'sent');
  const [call] = ok.calls();
  assert.deepEqual(JSON.parse(call!.stdin), { title: payload.title, body: payload.body, sound: true });
  assert.ok(!call!.argv.join(' ').includes('rm -rf'));
  await assert.rejects(deliver(recordingWrapper(t, '', 'exit 1').path), { code: 'protocol_error' });
  await assert.rejects(deliver('/nonexistent/osascript'), { code: 'protocol_error' });
  assert.equal(await deliver(recordingWrapper(t, '', 'sleep 3').path, 200), 'unknown');
});

test('channels from the environment', async (t) => {
  const file = join(tempDir(t), 'n.jsonl');
  const channel = createNotifierFromEnv({ MAILTRIX_NOTIFIER: `file:${file}` });
  assert.equal(channel.id, 'file');
  await channel.deliver(payload, new AbortController().signal);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { kind: 'message', severity: 'urgent', title: payload.title, body: payload.body, sound: true });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([createNotifierFromEnv({}).id, createNotifierFromEnv({ MAILTRIX_NOTIFIER: 'none' }).id], ['macos', 'none']);
  assert.throws(() => createNotifierFromEnv({ MAILTRIX_NOTIFIER: 'file:relative' }), { code: 'invalid_input' });
});
