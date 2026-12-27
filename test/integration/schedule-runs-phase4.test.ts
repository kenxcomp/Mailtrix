import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { hub } from './hub-harness.ts';
import { smtpHub } from './rich-harness.ts';
import { hourly, minute } from './schedule-harness.ts';
import { bounded, day } from './write-harness.ts';

test('SCHED-02 a restart after a large forward jump catches up once and a backward reset does not replay slots', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  const start = +r.clock.now();
  schedules.add({ ...hourly, always: true });
  await r.clock.jump(60 * minute);
  await r.run();
  await r.engine.stop();
  await r.clock.jump(7 * day + 10 * minute);
  const engine = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => engine.stop());
  await engine.runOnce({ force: true });
  assert.deepEqual(r.rows('SELECT slot, missed, trigger FROM schedule_runs ORDER BY slot'), [
    { slot: start + 60 * minute, missed: 0, trigger: 'cron' },
    { slot: start + 60 * minute + 7 * day, missed: 167, trigger: 'catch_up' },
  ]);
  await r.clock.jump(-7 * day - 10 * minute);
  await engine.runOnce({ force: true });
  assert.equal(r.rows('SELECT slot FROM schedule_runs').length, 2);
  await r.clock.jump(60 * minute);
  await engine.runOnce({ force: true });
  assert.equal(r.rows('SELECT slot FROM schedule_runs WHERE slot=?', start + 120 * minute).length, 1);
  assert.equal(r.rows('SELECT slot FROM schedule_runs WHERE slot=?', start + 60 * minute).length, 1);
});

test('SCHED-02 retention removes old slots but keeps the newest run of an inactive schedule', bounded, async (t) => {
  const r = await hub(t);
  const start = +r.clock.now();
  r.services.schedules.add({ ...hourly, always: true });
  r.services.schedules.add({ ...hourly, id: 'inactive', always: true });
  await r.clock.jump(60 * minute);
  await r.run();
  r.services.schedules.setEnabled('inactive', false);
  await r.clock.jump(60 * minute);
  await r.run();
  r.services.schedules.setEnabled(hourly.id, false);
  await r.engine.stop();
  await r.clock.jump(31 * day);
  const runner = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => runner.stop());
  await runner.start();
  await eventually(() => r.rows('SELECT slot FROM schedule_runs').length === 2, 3000, 'schedule retention');
  assert.deepEqual(r.rows('SELECT schedule_id, slot FROM schedule_runs ORDER BY schedule_id'), [
    { schedule_id: 'inactive', slot: start + 60 * minute }, { schedule_id: hourly.id, slot: start + 120 * minute },
  ]);
});

test('SCHED-05 followups omit both a Mailtrix reply and a separately synced answer', bounded, async (t) => {
  const r = await smtpHub(t);
  r.services.accounts.addMailbox(r.account.id, r.folders.sent);
  await r.run();
  // Without this rule they would also be listed as important and unread.
  r.services.rules.add({ name: 'Ordinary', match: { subject_contains: 'marker' }, action: { severity: 'normal' } });
  const inputs = ['Still unanswered marker', 'Answered by Mailtrix marker', 'Answered in Sent marker'];
  const original = [];
  for (const [index, subject] of inputs.entries()) {
    original.push(await r.receive({ subject, from: `person-${index}@example.test`, messageId: `<followup-${index}@example.test>`, text: 'Can you answer?' }));
  }
  const draft = await r.services.drafts.create({ accountId: r.account.id, kind: 'reply', messageId: original[1]!.id, body: 'Here is the answer.' });
  assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  assert.equal(r.smtp.deliveries.length, 1);
  r.server.mailbox(r.folders.sent).append(mail({
    from: r.account.address, to: 'person-2@example.test', subject: 'Re: Answered in Sent marker',
    inReplyTo: '<followup-2@example.test>', references: ['<followup-2@example.test>'], text: 'Already answered in another client.',
  }), { internalDate: r.clock.now(), seen: true });
  await r.run();
  await r.clock.jump(3 * day);
  r.services.schedules.add({ ...hourly, kind: 'followups' });
  r.services.schedules.run(hourly.id);
  await r.run();
  const report = r.services.schedules.get(hourly.id).lastRun;
  assert.equal(report?.state, 'done');
  const text = report.sections[0]?.text ?? '';
  assert.match(text, /Still unanswered marker/);
  assert.doesNotMatch(text, /Answered by Mailtrix marker|Answered in Sent marker/);
});

test('SCHED-05 a missed slot leaves coverage in place and a skipped unremarkable report advances it once', bounded, async (t) => {
  const { answer } = await import('./harness.ts');
  const { model, question } = await import('./schedule-harness.ts');
  const r = await hub(t);
  const http = await model(t, r);
  const schedules = r.services.schedules;
  schedules.add({ ...hourly, catchUp: 'skip' });
  await r.receive({ subject: 'First slot item' });
  const prompts: string[] = [];
  http.reply = ({ body }) => {
    if (!body.includes('noteworthy')) return { body: answer() };
    const user = question(body).user;
    prompts.push(user);
    return { body: answer({ noteworthy: !user.includes('Unremarkable item'), text: 'One report section' }) };
  };
  await r.clock.jump(60 * minute - 1000);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.state, 'done');
  const initialCoverage = r.rows('SELECT upto_message_id FROM schedule_coverage');
  await r.receive({ subject: 'Unremarkable item' });
  await r.clock.jump(72 * minute);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.reason, 'missed');
  assert.deepEqual(r.rows('SELECT upto_message_id FROM schedule_coverage'), initialCoverage);
  await r.clock.jump(48 * minute - 1000);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.reason, 'not_noteworthy');
  assert.notDeepEqual(r.rows('SELECT upto_message_id FROM schedule_coverage'), initialCoverage);
  await r.receive({ subject: 'Newest actionable item' });
  await r.clock.jump(60 * minute - 1000);
  await r.run();
  assert.equal(schedules.get(hourly.id).lastRun?.state, 'done');
  assert.equal(prompts.length, 3);
  assert.match(prompts[0]!, /First slot item/);
  assert.match(prompts[1]!, /Unremarkable item/);
  assert.doesNotMatch(prompts[1]!, /First slot item/);
  assert.match(prompts[2]!, /Newest actionable item/);
  assert.doesNotMatch(prompts[2]!, /First slot item|Unremarkable item/);
});

test('SCHED-05 an automatic run that exhausts recovery moves no coverage and the next slot sees its mail', bounded, async (t) => {
  const r = await hub(t);
  r.services.schedules.add(hourly);
  await r.receive({ subject: 'Already covered slot marker' });
  await r.clock.jump(60 * minute - 1000);
  await r.run();
  const first = r.rows('SELECT upto_message_id FROM schedule_coverage');
  assert.equal(first.length, 1);
  await r.receive({ subject: 'Mail from the failed slot' });
  await r.clock.jump(60 * minute - 1000);
  await r.engine.stop();
  const stopped = new Error('Interrupted scheduled run');
  const deps = { ...r, zone: r.zone.read, http: r.net.transport };
  for (let attempt = 0; attempt < 3; attempt++) {
    const engine = await createEngine({ ...deps, checkpoint(name) { if (name === 'schedule.claimed') throw stopped; } });
    try { await assert.rejects(engine.runOnce({ force: true }), (error) => error === stopped); }
    finally { await engine.stop(); }
  }
  const recovered = await createEngine(deps);
  t.after(() => recovered.stop());
  await recovered.runOnce({ force: true });
  assert.deepEqual(r.rows("SELECT reason FROM schedule_runs WHERE state='failed'"), [{ reason: 'repeated_crash' }]);
  assert.deepEqual(r.rows('SELECT upto_message_id FROM schedule_coverage'), first);
  await r.clock.jump(60 * minute);
  await recovered.runOnce({ force: true });
  const section = r.services.schedules.get(hourly.id).lastRun!.sections[0]!.text;
  assert.match(section, /Mail from the failed slot/);
  assert.doesNotMatch(section, /Already covered slot marker/);
});

test('SCHED-05 briefing orders effective severity before descending receive time', bounded, async (t) => {
  const { answer } = await import('./harness.ts');
  const { model, question } = await import('./schedule-harness.ts');
  const r = await hub(t);
  const http = await model(t, r);
  r.services.rules.add({ name: 'Urgent items', match: { subject_contains: 'Urgent fixture' }, action: { severity: 'urgent' } });
  await r.receive({ subject: 'Urgent fixture older' });
  await r.receive({ subject: 'Urgent fixture newer' });
  await r.receive({ subject: 'Important fixture newest' });
  const prior = http.requests.length;
  http.reply = () => ({ body: answer({ noteworthy: true, text: 'Status report' }) });
  r.services.schedules.add(hourly);
  await r.services.schedules.preview(hourly.id);
  const { user } = question(http.requests[prior]!.body);
  const positions = ['Urgent fixture newer', 'Urgent fixture older', 'Important fixture newest'].map((subject) => user.indexOf(subject));
  assert.ok(positions[0]! >= 0 && positions[0]! < positions[1]! && positions[1]! < positions[2]!);
});

test('SCHED-07 a running daemon consumes a manual request once without waiting for a cron slot', bounded, async (t) => {
  const r = await hub(t);
  r.services.schedules.add({ ...hourly, always: true, cron: '@daily' });
  await r.engine.start();
  const { runId } = r.services.schedules.run(hourly.id);
  await r.clock.advance(10_000);
  await eventually(() => r.rows('SELECT state FROM schedule_runs WHERE id=?', runId)[0]?.state === 'done', 4000, 'manual daemon run');
  assert.deepEqual(r.rows('SELECT trigger, slot FROM schedule_runs'), [{ trigger: 'manual', slot: null }]);
  assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 1);
});
