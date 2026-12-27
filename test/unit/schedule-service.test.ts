import assert from 'node:assert/strict';
import test from 'node:test';
import type { NewSchedule } from '../../src/app/hub-services.ts';
import { DAY, HOUR, hubHome, scheduleWorker } from './hub-support.ts';

const base: NewSchedule = { id: 'morning', kind: 'briefing', cron: '0 8 * * 1-5' };

test('a schedule is stored with its defaults and shows its next times in its zone', (t) => {
  const f = hubHome(t);
  f.services.schedules.add(base);
  f.services.schedules.add({ id: 'a-1', kind: 'followups', cron: '@daily', title: 'Open ends', prompt: ' be brief ', timezone: 'Europe/Berlin', accountIds: ['b', 'b'], channelIds: ['native'], catchUp: 'skip', unansweredDays: 5, always: true });
  const [first, second] = f.services.schedules.list();
  assert.deepEqual(first, {
    id: 'a-1', title: 'Open ends', kind: 'followups', cron: '@daily', timezone: 'Europe/Berlin', accountIds: ['b'], channelIds: ['native'], unansweredDays: 5, always: true, catchUp: 'skip', enabled: true,
    nextAt: new Date('2026-06-15T22:00Z'), lastRun: null,
  });
  assert.deepEqual([second!.title, second!.timezone, second!.accountIds, second!.channelIds, second!.unansweredDays, second!.always, second!.catchUp], ['Briefing', null, null, ['native'], null, false, 'latest']);
  const details = f.services.schedules.get('morning');
  assert.deepEqual([details.prompt, details.next.map(({ timezone, local }) => `${local} ${timezone}`)], [null, ['2026-06-16 08:00 UTC', '2026-06-17 08:00 UTC', '2026-06-18 08:00 UTC']]);
  f.zone.name = 'America/New_York';
  assert.deepEqual(f.services.schedules.get('morning').next[0], { at: new Date('2026-06-16T12:00Z'), timezone: 'America/New_York', local: '2026-06-16 08:00' });
  assert.equal(f.services.schedules.get('a-1').prompt, 'be brief');
  assert.deepEqual(f.rows("SELECT actor, detail_json FROM audit_log WHERE event = 'schedule.changed'"), ['cli {"action":"add","schedule":"morning"}', 'cli {"action":"add","schedule":"a-1"}']);
});

test('what cannot work is refused', (t) => {
  const f = hubHome(t);
  f.services.schedules.add(base);
  const refused = (more: Partial<NewSchedule>, code: string) => assert.throws(() => f.services.schedules.add({ ...base, id: 'x', ...more }), { code }, JSON.stringify(more).slice(0, 60));
  for (const more of [
    { id: 'Bad Id' }, { id: '' }, { kind: 'x' as never }, { cron: '* * * * *' }, { cron: '0 8 * *' }, { cron: '0 0 30 2 *' }, { timezone: 'Mars/Base' }, { title: '' }, { title: 'x'.repeat(101) }, { title: 'a\nb' },
    { kind: 'custom' as const }, { kind: 'custom' as const, prompt: ' ' }, { prompt: 'x'.repeat(4001) }, { unansweredDays: 3 }, { kind: 'followups' as const, unansweredDays: 30 }, { kind: 'followups' as const, unansweredDays: 0 },
    { accountIds: [] }, { channelIds: [] }, { catchUp: 'x' as never },
  ]) refused(more, 'invalid_input');
  refused({ id: 'morning' }, 'conflict');
  refused({ accountIds: ['nobody'] }, 'not_found');
  refused({ channelIds: ['nobody'] }, 'not_found');
  for (const call of [() => f.services.schedules.get('x'), () => f.services.schedules.setEnabled('x', true), () => f.services.schedules.remove('x'), () => f.services.schedules.run('x')]) assert.throws(call, { code: 'not_found' });
  for (let n = 1; n < 50; n += 1) f.services.schedules.add({ ...base, id: `s${n}` });
  refused({}, 'invalid_input');
  assert.equal(f.services.schedules.list().length, 50);
});

test('enabling starts nothing from the past, and an empty list never comes to mean all', async (t) => {
  const f = hubHome(t);
  const { worker } = scheduleWorker(f);
  f.services.schedules.add({ ...base, cron: '@hourly', accountIds: ['a'] });
  f.services.schedules.setEnabled('morning', false);
  assert.deepEqual([f.services.schedules.get('morning').next, f.services.schedules.list()[0]!.nextAt], [[], null]);
  await f.clock.advance(3 * DAY);
  await worker.tick();
  f.services.schedules.setEnabled('morning', true);
  await worker.tick();
  assert.deepEqual(f.rows('SELECT * FROM schedule_runs'), []);
  await f.services.accounts.remove('a');
  assert.deepEqual(f.rows('SELECT account_ids, enabled FROM schedules'), ['[] 0']);
  assert.throws(() => f.services.schedules.setEnabled('morning', true), { code: 'conflict' });
  await f.clock.advance(3 * HOUR);
  await worker.tick();
  assert.deepEqual(f.rows('SELECT * FROM schedule_runs'), []);
});

test('a run by hand is queued once, also of a disabled schedule, and goes with it', (t) => {
  const f = hubHome(t);
  f.services.schedules.add(base);
  f.services.schedules.setEnabled('morning', false);
  const { runId } = f.services.schedules.run('morning');
  assert.equal(f.services.schedules.run('morning').runId, runId);
  const { lastRun } = f.services.schedules.get('morning');
  assert.deepEqual(lastRun, { id: runId, trigger: 'manual', state: 'pending', reason: null, slot: null, missed: 0, createdAt: f.clock.now(), finishedAt: null, sections: [], deliveries: [] });
  f.services.schedules.remove('morning');
  assert.deepEqual([f.rows('SELECT * FROM schedule_runs'), f.services.schedules.list()], [[], []]);
});

test('a preview says what a run would give and leaves nothing', async (t) => {
  const f = hubHome(t);
  f.services.schedules.add({ ...base, kind: 'custom', prompt: 'everything' });
  const before = f.rows('SELECT * FROM audit_log').length;
  assert.deepEqual([(await f.services.schedules.preview('morning')).reason], ['nothing_new']);
  f.mail({ subject: 'hello', ago: 0.5 });
  const { state, reason, sections } = await f.services.schedules.preview('morning');
  assert.deepEqual([state, reason, sections.map(({ accountId, engine, fallbackReason, noteworthy }) => [accountId, engine, fallbackReason, noteworthy])], ['done', null, [['a', 'template', null, true], ['b', 'none', null, false]]]);
  assert.match(sections[0]!.text, /hello — Alice/);
  f.db.exec("UPDATE accounts SET enabled = 0");
  assert.deepEqual(await f.services.schedules.preview('morning'), { state: 'failed', reason: 'no_account', sections: [] });
  f.db.exec("UPDATE notifier_channels SET enabled = 0");
  assert.deepEqual(await f.services.schedules.preview('morning'), { state: 'failed', reason: 'no_channel', sections: [] });
  for (const table of ['schedule_runs', 'schedule_sections', 'schedule_coverage', 'schedule_deliveries']) assert.deepEqual(f.rows(`SELECT * FROM ${table}`), []);
  assert.equal(f.rows('SELECT * FROM audit_log').length, before);
});
