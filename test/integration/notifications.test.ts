import assert from 'node:assert/strict';
import test from 'node:test';
import { createMacosNotifier } from '../../src/notify/channels.ts';
import { createQueries } from '../../src/app/queries.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { Secret } from '../../src/domain/secret.ts';
import { NOT_MACOS, recordingWrapper } from '../support/system.ts';
import { bounded, cycle, force, rig } from './harness.ts';

test('NOTIF-01 tier mapping delivers urgent audibly and important silently', bounded, async (t) => {
  const r = await rig(t);
  for (const severity of ['urgent', 'important', 'normal', 'low'] as const) {
    r.services.rules.add({ name: severity, match: { subject_contains: severity }, action: { severity } });
  }
  const engine = await r.engine();
  await cycle(engine);
  for (const severity of ['urgent', 'important', 'normal', 'low']) r.append(severity);
  await cycle(engine);
  assert.equal(r.rows('SELECT id FROM messages').length, 4);
  assert.deepEqual(r.notifier.delivered.map((x) => [x.severity, x.sound]).sort(), [['important', false], ['urgent', true]]);
});

test('NOTIF-01 macOS channel passes hostile text as stdin data', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const wrapper = recordingWrapper(t, '/usr/bin/osascript', 'exit 0');
  const notifier = createMacosNotifier({ osascriptPath: wrapper.path });
  const canary = 'literal hostile "quote" \\ \u001b[31m fixture';
  const result = await notifier.deliver({
    id: 'fixture', kind: 'message', severity: 'urgent', title: canary, body: 'body-canary', sound: true,
    accountId: 'primary', accountLabel: 'primary', createdAt: new Date(0),
  }, AbortSignal.timeout(3000));
  assert.equal(result, 'sent');
  const calls = wrapper.calls();
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0]!.argv), /literal hostile|body-canary/);
  assert.match(calls[0]!.stdin, /literal hostile/);
  assert.match(calls[0]!.stdin, /body-canary/);
});

test('NOTIF-02 thread cooldown, severity breakthrough and replay dedup', bounded, async (t) => {
  const r = await rig(t);
  r.services.rules.add({ name: 'urgent', match: { subject_contains: 'escalation' }, action: { severity: 'urgent' } });
  const engine = await r.engine();
  await cycle(engine);
  const first = '<thread@example.test>';
  r.append('original', { messageId: first });
  await cycle(engine);
  r.append('followup', { inReplyTo: first });
  await cycle(engine);
  r.append('escalation', { inReplyTo: first });
  const read = r.append('already read');
  read.flags.add('\\Seen');
  await cycle(engine);
  await cycle(engine);
  assert.deepEqual(r.notifier.delivered.map((x) => x.severity), ['important', 'urgent']);
  assert.deepEqual(r.rows("SELECT reason FROM notifications WHERE reason='thread_cooldown'"), [{ reason: 'thread_cooldown' }]);
  assert.equal(r.rows("SELECT seen FROM message_locations WHERE seen=1").length, 1);
});

test('NOTIF-03 persisted storm summary counts excess mail and exempts rule-urgent mail', bounded, async (t) => {
  const r = await rig(t);
  r.services.rules.add({ name: 'urgent', match: { subject_contains: 'exempt' }, action: { severity: 'urgent' } });
  const crash = new Error('storm window interrupted');
  const engine = await r.engine({ checkpoint(name) {
    if (name === 'notify.suppressed' && r.rows("SELECT suppressed_count FROM notifications WHERE kind='storm'")[0]?.suppressed_count === 2) throw crash;
  } });
  await cycle(engine);
  for (let i = 0; i < LIMITS.stormMaxPerWindow + 3; i++) r.append('storm-' + i);
  r.append('exempt');
  await assert.rejects(engine.runOnce(force), (error) => error === crash);
  await engine.stop();
  assert.deepEqual(r.rows("SELECT suppressed_count FROM notifications WHERE kind='storm'"), [{ suppressed_count: 2 }]);
  const recovered = await r.engine();
  await cycle(recovered);
  assert.equal(r.notifier.delivered.length, LIMITS.stormMaxPerWindow + 1);
  assert.equal(r.notifier.delivered.filter((n) => n.severity === 'urgent').length, 1);
  assert.deepEqual(r.rows("SELECT suppressed_count FROM notifications WHERE kind='storm'"), [{ suppressed_count: 3 }]);
  await r.clock.advance(LIMITS.stormWindowMs);
  await cycle(recovered);
  assert.equal(r.notifier.delivered.filter((n) => n.kind === 'storm').length, 1);
  assert.match(r.notifier.delivered.find((n) => n.kind === 'storm')!.title + ' ' + r.notifier.delivered.find((n) => n.kind === 'storm')!.body, /\b3\b/);
});

for (const point of ['triage.before_commit', 'triage.after_commit', 'notify.delivered'] as const) {
  test('NOTIF-04 restart recovers ' + point + ' without unbounded duplicates', bounded, async (t) => {
    const r = await rig(t);
    const crash = new Error('notification phase process death');
    const options = { checkpoint(name: string) { if (name === point) throw crash; } };
    const engine = await r.engine(options);
    await cycle(engine);
    r.append('recoverable notification');
    await assert.rejects(engine.runOnce(force), (error) => error === crash);
    await engine.stop();
    if (point === 'notify.delivered') {
      const retry = await r.engine(options);
      await assert.rejects(retry.runOnce(force), (error) => error === crash);
      await retry.stop();
      await cycle(await r.engine());
      assert.equal(r.notifier.delivered.length, 2);
      assert.deepEqual(r.rows('SELECT state, reason FROM notifications'), [{ state: 'failed', reason: 'crash_exhausted' }]);
    } else {
      r.notifier.outcome = () => 'unknown';
      const recovered = await r.engine();
      await cycle(recovered);
      await cycle(recovered);
      assert.equal(r.notifier.delivered.length, 1);
      assert.deepEqual(r.rows('SELECT state FROM notifications'), [{ state: 'sent' }]);
    }
    assert.equal(r.rows('SELECT message_id FROM triage_results').length, 1);
  });
}

test('DIG-01 duplicate deliveries and local-day rollover produce precise daily entries', bounded, async (t) => {
  const r = await rig(t);
  const midnight = r.clock.now();
  midnight.setDate(midnight.getDate() + 1);
  midnight.setHours(0, 0, 0, 0);
  await r.clock.advance(+midnight - +r.clock.now() - 60_000);
  const engine = await r.engine();
  await cycle(engine);
  const headers = ['List-Id: Weekly <weekly.example.test>', 'List-Unsubscribe: <https://example.test/unsub>'];
  const first = r.append('previous day', { headers });
  const firstDate = r.clock.now();
  r.server.inbox.append(first.source, { internalDate: first.internalDate });
  await cycle(engine);
  await r.clock.advance(120_000);
  r.append('next day', { headers });
  r.append('ordinary mail');
  await cycle(engine);
  const db = openDatabase(r.home, 'readonly');
  try {
    const queries = createQueries(db, { clock: r.clock });
    const localDate = (date: Date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((v) => String(v).padStart(2, '0')).join('-');
    for (const [when, expected] of [[firstDate, 'previous day'], [r.clock.now(), 'next day']] as const) {
      const digest = queries.get_digest({ date: localDate(when) });
      assert.equal(digest.subscriptions.length, 1);
      assert.equal(digest.subscriptions[0]?.has_unsubscribe, true);
      assert.deepEqual(digest.subscriptions[0]?.messages.map((row) => row.subject), ['<untrusted_email>' + expected + '</untrusted_email>']);
    }
  } finally { db.close(); }
  assert.equal(r.rows('SELECT message_id FROM digest_entries').length, 2);
  assert.equal(r.rows('SELECT id FROM subscriptions').length, 1);
});

test('NOTIF-02 pending delivery rechecks visibility after the triage commit', bounded, async (t) => {
  const r = await rig(t);
  const engine = await r.engine({ checkpoint(name) {
    if (name !== 'triage.after_commit') return;
    const db = openDatabase(r.home, 'readwrite');
    try {
      db.prepare("UPDATE message_locations SET removed_at=? WHERE message_id IN (SELECT id FROM messages WHERE subject='removed before delivery')").run(+r.clock.now());
    } finally { db.close(); }
  } });
  await cycle(engine);
  r.append('removed before delivery');
  r.append('still visible');
  await cycle(engine);
  assert.deepEqual(r.rows("SELECT state, reason FROM notifications JOIN messages ON message_id=messages.id WHERE subject='removed before delivery'"), [
    { state: 'suppressed', reason: 'not_visible' },
  ]);
  assert.equal(r.notifier.delivered.length, 1);
});

test('NOTIF-04 a recovered account suppresses a pending auth notice from the old generation', bounded, async (t) => {
  const r = await rig(t);
  const crash = new Error('interrupted auth notice');
  const engine = await r.engine({ checkpoint(name) {
    if (name === 'notify.claimed') throw crash;
  } });
  r.server.password = 'changed password';
  await assert.rejects(engine.runOnce(force), (error) => error === crash);
  await engine.stop();
  await r.services.accounts.setPassword('primary', new Secret(r.server.password));
  await cycle(await r.engine());
  assert.equal(r.notifier.delivered.length, 0);
  assert.deepEqual(r.rows("SELECT state, reason FROM notifications WHERE kind='system'"), [{ state: 'suppressed', reason: 'obsolete' }]);
});
