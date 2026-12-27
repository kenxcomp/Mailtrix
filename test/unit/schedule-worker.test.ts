import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { deleteOldRuns, takeBack } from '../../src/storage/schedule-runs.ts';
import { DAY, HOUR, hubHome, says, scheduleWorker, type FakeModel, type HubHome } from './hub-support.ts';

const MINUTE = 60_000;
/** The clock starts at 12:00 UTC, so the first slot comes after an hour. */
const hourly = { id: 'r', kind: 'briefing', cron: '0 * * * *' } as const;
const RUNS = 'SELECT trigger, state, reason, missed, attempts FROM schedule_runs ORDER BY id';

function setup(t: TestContext, options: { model?: FakeModel; checkpoint?: (name: string, accountId: string) => Promise<void> } = {}) {
  const f = hubHome(t);
  return { ...f, ...scheduleWorker(f, options), coverage: () => f.rows('SELECT account_id, upto_message_id FROM schedule_coverage ORDER BY account_id') };
}
/** Lets time pass while the promise works, because a wait for mail sleeps on the clock. */
async function through(f: HubHome, work: Promise<void>, step = 5_000): Promise<void> {
  let ended = false;
  const settled = work.finally(() => { ended = true; });
  settled.catch(() => {});
  while (!ended) { await f.clock.advance(step); await new Promise((resolve) => setImmediate(resolve)); }
  await settled;
}

test('one run for each slot: mail is asked for first, then a section for each account, a coverage and a delivery', async (t) => {
  const asked: string[] = [];
  const f = setup(t, { model: ({ accountId, user }) => { asked.push(`${accountId} ${/secret of (.)/.exec(user)?.[1]}`); return says(`about ${accountId}`); } });
  f.services.schedules.add(hourly);
  await f.worker.workOff();
  assert.deepEqual([f.rows(RUNS), f.worker.nextDue()], [[], f.now() + HOUR]);
  await f.clock.advance(HOUR);
  const [a, b] = [f.mail({ subject: 'secret of a' }), f.mail({ subject: 'secret of b', account: 'b' })];
  await f.worker.workOff();
  assert.deepEqual([asked, f.synced, f.reports.length], [['a a', 'b b'], ['a', 'b'], 1]);
  assert.deepEqual(f.rows(RUNS), ['cron done - 0 1']);
  assert.deepEqual([f.coverage(), f.rows('SELECT channel, state FROM schedule_deliveries')], [[`a ${a}`, `b ${b}`], ['native pending']]);
  const { lastRun } = f.services.schedules.get('r');
  assert.deepEqual([lastRun!.slot, lastRun!.sections.map(({ accountId, text }) => `${accountId}: ${text}`), lastRun!.deliveries], [f.clock.now(), ['a: about a', 'b: about b'], [{ channel: 'native', state: 'pending', reason: null, sentAt: null }]]);
  assert.deepEqual(f.rows("SELECT account_id, detail_json FROM audit_log WHERE event = 'schedule.finished'"), ['- {"schedule":"r","run":1,"state":"done","reason":null,"sections":2}']);
  await f.worker.workOff();
  assert.equal(f.rows(RUNS).length, 1);
});

test('nothing new, not noteworthy and always', async (t) => {
  const f = setup(t, { model: () => says('meh', false) });
  f.services.schedules.add({ ...hourly, accountIds: ['a'] });
  f.services.schedules.add({ ...hourly, id: 's', accountIds: ['a'], always: true });
  const states = async () => { await f.clock.advance(HOUR); await f.worker.workOff(); return f.rows("SELECT schedule_id, state, reason FROM schedule_runs ORDER BY id DESC LIMIT 2").sort(); };
  assert.deepEqual(await states(), ['r skipped nothing_new', 's done -']);
  assert.deepEqual(f.coverage(), ['a 0', 'a 0']);
  const id = f.mail();
  assert.deepEqual(await states(), ['r skipped not_noteworthy', 's done -']);
  assert.deepEqual(f.coverage(), [`a ${id}`, `a ${id}`]);
});

test('automatic reports have no gap and no overlap, whatever happens in between', async (t) => {
  const f = setup(t);
  f.services.schedules.add({ ...hourly, accountIds: ['a'] });
  const report = async (hours: number, by: 'slot' | 'hand' = 'slot') => {
    if (hours > 0) await f.clock.advance(hours * HOUR);
    if (by === 'hand') f.services.schedules.run('r');
    await f.worker.workOff();
    const { lastRun } = f.services.schedules.get('r');
    return [lastRun!.trigger, lastRun!.state, lastRun!.reason, [...(lastRun!.sections[0]?.text ?? '').matchAll(/\] (\S+) — /g)].map((match) => match[1]).sort().join(' ')];
  };
  f.mail({ subject: 'one', ago: 0 });
  assert.deepEqual(await report(1), ['cron', 'done', null, 'one']);
  f.mail({ subject: 'late', ago: 20 });
  f.mail({ subject: 'two', ago: 0 });
  assert.deepEqual(await report(0, 'hand'), ['manual', 'done', null, 'one two'], 'the last hour, as a first report');
  assert.deepEqual(await report(0, 'hand'), ['manual', 'done', null, 'one two']);
  assert.deepEqual(await report(1), ['cron', 'done', null, 'late two']);
  f.mail({ subject: 'three', ago: 0 });
  f.db.exec('UPDATE notifier_channels SET enabled = 0');
  assert.deepEqual(await report(1), ['cron', 'failed', 'no_channel', '']);
  f.db.exec('UPDATE notifier_channels SET enabled = 1');
  await f.clock.advance(HOUR + 30 * MINUTE);
  assert.deepEqual(await report(20), ['catch_up', 'done', null, 'three']);
});

test('a sleep leads to at most one run for each schedule', async (t) => {
  const f = setup(t);
  f.services.schedules.add({ ...hourly, id: 'a' });
  f.services.schedules.add({ ...hourly, id: 'b', cron: '0 8 * * *' });
  f.services.schedules.add({ ...hourly, id: 'c', catchUp: 'skip' });
  f.services.schedules.add({ ...hourly, id: 'd', cron: '0 23 * * *' });
  // 06:30 on Thursday, from 12:00 on Monday.
  await f.clock.jump(2 * DAY + 18.5 * HOUR);
  await f.worker.workOff();
  await f.worker.workOff();
  assert.deepEqual(f.rows('SELECT schedule_id, trigger, state, reason, missed FROM schedule_runs ORDER BY schedule_id'), [
    'a catch_up skipped nothing_new 65', 'b catch_up skipped missed 1', 'c catch_up skipped missed 65', 'd catch_up skipped nothing_new 2',
  ]);
});

test('a clock that was wrong neither silences a schedule nor starts a slot twice', async (t) => {
  const f = setup(t);
  f.services.schedules.add({ ...hourly });
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  const cursor = f.now();
  for (const [ahead, expected] of [[24 * HOUR, 1], [26 * HOUR, 2]] as const) {
    f.db.prepare('UPDATE schedules SET cursor_at = ?').run(f.now() + ahead);
    await f.worker.workOff();
    await f.clock.advance(HOUR);
    await f.worker.workOff();
    assert.equal(f.rows(RUNS).length, expected);
  }
  f.db.prepare('UPDATE schedules SET cursor_at = ?').run(cursor - 1);
  f.db.exec("UPDATE schedules SET cron = '0 13 * * *'");
  await f.worker.workOff();
  assert.equal(f.rows(RUNS).length, 2, 'the row of the slot is there');
});

test('it waits for sync and triage of the accounts that can, for 2 minutes at most', async (t) => {
  const f = setup(t);
  f.services.schedules.add(hourly);
  const waited = async () => { const began = f.now(); f.services.schedules.run('r'); await through(f, f.worker.workOff()); return f.now() - began; };
  assert.ok(await waited() <= 10_000);
  f.state.hasSynced = (id) => id !== 'b';
  assert.ok(await waited() >= LIMITS.scheduleSyncWaitMs);
  f.synced.length = 0;
  f.state.heldBack.add('b');
  f.mail({ account: 'b', subject: 'old news' });
  assert.ok(await waited() <= 10_000);
  assert.deepEqual(f.synced, ['a']);
  assert.match(f.services.schedules.get('r').lastRun!.sections[1]!.text, /This account was (never|last) synced/);
  const id = f.mail({ waiting: true });
  assert.ok(await waited() >= LIMITS.scheduleSyncWaitMs);
  let ready = false;
  const work = (async () => { f.services.schedules.run('r'); await f.worker.workOff(); ready = true; })();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ready, false);
  f.db.prepare("UPDATE triage_jobs SET state = 'done' WHERE message_id = ?").run(id);
  f.worker.progress();
  await work;
});

test('an account that was changed or removed loses its section, and the run goes on', async (t) => {
  const f = setup(t, { model: async ({ accountId }) => { if (accountId === 'a') f.db.exec("UPDATE accounts SET generation = 'new' WHERE id = 'a'"); return says('x'); } });
  f.mail({ ago: 0 });
  f.mail({ account: 'b', ago: 0 });
  f.services.schedules.add(hourly);
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  assert.deepEqual([f.rows(RUNS), f.rows('SELECT account_id, engine FROM schedule_sections'), f.coverage().map((row) => row[0])], [['cron done - 0 1'], ['b llm'], ['b']]);
});

test('an account that changes after its section was stored loses it too, and its mail stays new', async (t) => {
  const f = setup(t, { model: async ({ accountId }) => { if (accountId === 'b') f.db.exec("UPDATE accounts SET generation = 'new' WHERE id = 'a'"); return says('x'); } });
  f.mail({ ago: 0 });
  f.mail({ account: 'b', ago: 0 });
  f.services.schedules.add(hourly);
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  assert.deepEqual([f.rows(RUNS), f.rows('SELECT account_id, engine FROM schedule_sections'), f.coverage().map((row) => row[0])], [['cron done - 0 1'], ['b llm'], ['b']]);
  f.db.exec("UPDATE accounts SET generation = 'newer' WHERE id = 'b'");
  assert.deepEqual(f.rows('SELECT account_id FROM schedule_sections'), ['b'], 'a run that has ended keeps its text');
});

test('a failure in the middle keeps the stored sections, and the third ends the run', async (t) => {
  const asked: string[] = [];
  let failures = 0;
  const f = setup(t, { model: ({ accountId }) => { asked.push(accountId); if (accountId === 'b') { failures += 1; throw new Error('broken'); } return says('x'); } });
  f.mail({ ago: 0 });
  f.mail({ account: 'b', ago: 0 });
  f.services.schedules.add(hourly);
  await f.clock.advance(HOUR);
  for (let attempt = 1; attempt <= 3; attempt += 1) await assert.rejects(f.worker.workOff(), /broken/);
  await f.worker.workOff();
  assert.deepEqual([failures, asked, f.rows(RUNS), f.coverage()], [3, ['a', 'b', 'b', 'b'], ['cron failed repeated_crash 0 3'], []]);
});

test('a claim that ran out stores nothing more, and an engine that starts takes runs back', async (t) => {
  let hang = true;
  const f = setup(t, { model: async ({ accountId }) => { if (hang && accountId === 'b') { hang = false; await f.clock.jump(LIMITS.scheduleClaimMs); } return says('x'); } });
  f.mail({ ago: 0 });
  f.mail({ account: 'b', ago: 0 });
  f.services.schedules.add(hourly);
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  assert.deepEqual([f.rows(RUNS), f.rows('SELECT account_id FROM schedule_sections')], [['cron done - 0 2'], ['a', 'b']]);

  f.db.exec("INSERT INTO schedule_runs (schedule_id, slot, trigger, state, schedule_json, created_at) VALUES ('r', 1, 'cron', 'pending', '{}', 0), ('r', 2, 'cron', 'pending', '{}', 0)");
  f.db.exec("UPDATE schedule_runs SET state = 'running', claim = 'x', claimed_until = 9e15, attempts = slot + 1 WHERE slot IN (1, 2)");
  takeBack(f.db, f.now());
  assert.deepEqual(f.rows('SELECT slot, state, reason FROM schedule_runs WHERE slot < 3 ORDER BY slot'), ['1 pending -', '2 failed repeated_crash']);
});

test('a stop in the middle gives the run back without counting it', async (t) => {
  const f = setup(t, { model: () => { f.vitals.requestStop(); return says('x'); } });
  f.mail({ ago: 0 });
  f.mail({ account: 'b', ago: 0 });
  f.services.schedules.add(hourly);
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  assert.deepEqual([f.rows(RUNS), f.rows('SELECT account_id FROM schedule_sections')], [['cron pending - 0 0'], ['a']]);
});

test('a schedule or channel that goes during a run gets nothing from it', async (t) => {
  let act = () => {};
  const f = setup(t, { model: () => { act(); return says('x'); } });
  f.db.exec("INSERT INTO credential_refs (ref, kind, state, updated_at) VALUES ('c1', 'channel', 'active', 0), ('c2', 'channel', 'active', 0)");
  const channel = (ref: string) => f.db.prepare("INSERT INTO notifier_channels (id, kind, credential_ref, enabled, min_severity, content, account_ids, config_json, created_at) VALUES ('hook', 'webhook', ?, 1, 'important', 'full', NULL, '{}', 0)").run(ref);
  channel('c1');
  f.services.schedules.add({ ...hourly, accountIds: ['a'], channelIds: ['native', 'hook'] });
  f.mail({ ago: 0 });
  await f.clock.advance(HOUR);
  act = () => {
    f.db.exec("UPDATE schedules SET channel_ids = '[\"native\"]'; DELETE FROM notifier_channels WHERE id = 'hook'");
    channel('c2');
    act = () => {};
  };
  await f.worker.workOff();
  assert.deepEqual(f.rows('SELECT channel FROM schedule_deliveries'), ['native']);
  f.mail({ ago: 0 });
  act = () => { f.services.schedules.remove('r'); };
  await f.clock.advance(HOUR);
  await f.worker.workOff();
  assert.deepEqual(f.rows(RUNS), []);
});

test('runs go 30 days after their slot, but the newest of a schedule stays', async (t) => {
  const f = setup(t);
  f.services.schedules.add({ ...hourly, cron: '0 13 * * *' });
  for (let day = 0; day < 3; day += 1) { await f.clock.advance(DAY); await f.worker.workOff(); }
  deleteOldRuns(f.db, f.now() + 27 * DAY);
  assert.equal(f.rows(RUNS).length, 3);
  deleteOldRuns(f.db, f.now() + 27 * DAY + 2 * HOUR);
  assert.equal(f.rows(RUNS).length, 2);
  deleteOldRuns(f.db, f.now() + 99 * DAY);
  assert.equal(f.rows(RUNS).length, 1);
});
