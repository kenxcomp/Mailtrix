import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { answer } from './harness.ts';
import { hub } from './hub-harness.ts';
import { hourly, minute, model, question } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

for (const point of ['schedule.claimed', 'schedule.section_done', 'schedule.before_commit', 'schedule.after_commit',
  'report.claimed', 'report.before_authorize', 'report.after_authorize', 'report.delivered'] as const) {
  test(`SCHED-03 recovery at ${point} preserves slot and committed sections`, bounded, async (t) => {
    const crash = new Error(`interrupted at ${point}`);
    const r = await hub(t, { engine: { checkpoint(name) { if (name === point) throw crash; } } });
    const http = await model(t, r);
    http.reply = (req) => ({ body: answer(question(req.body).user.includes('Report item') && req.body.includes('noteworthy')
      ? { noteworthy: true, text: 'Report section' } : undefined) });
    await r.receive({ subject: 'Report item' });
    r.services.schedules.add({ ...hourly, always: true });
    await r.clock.jump(59 * minute);
    await r.clock.jump(minute);
    await assert.rejects(r.run(), (error) => error === crash);
    await r.engine.stop();
    const replacement = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
    t.after(() => replacement.stop());
    await replacement.runOnce({ force: true });
    assert.equal(r.rows('SELECT id FROM schedule_runs').length, 1);
    assert.equal(r.rows('SELECT run_id FROM schedule_sections').length, 1);
    assert.equal(r.rows('SELECT id FROM schedule_deliveries').length, 1);
    assert.equal(http.requests.filter(({ body }) => body.includes('noteworthy')).length, 1);
    const sent = r.notifier.delivered.filter(({ kind }) => kind === 'report').length;
    assert.ok(sent >= 1 && sent <= (point === 'report.delivered' ? 2 : 1));
  });
}

test('SCHED-03 the third interrupted attempt fails the run without coverage or delivery', bounded, async (t) => {
  const r = await hub(t);
  r.services.schedules.add({ ...hourly, always: true });
  r.services.schedules.run(hourly.id);
  await r.engine.stop();
  const crash = new Error('run interrupted');
  for (let i = 0; i < 3; i++) {
    const engine = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport, checkpoint(name) {
      if (name === 'schedule.claimed') throw crash;
    } });
    try { await assert.rejects(engine.runOnce({ force: true }), (error) => error === crash); }
    finally { await engine.stop(); }
  }
  const survivor = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => survivor.stop());
  await survivor.runOnce({ force: true });
  assert.deepEqual(r.rows('SELECT state, reason, attempts FROM schedule_runs'), [{ state: 'failed', reason: 'repeated_crash', attempts: 3 }]);
  assert.deepEqual(r.rows('SELECT * FROM schedule_coverage'), []);
  assert.deepEqual(r.rows('SELECT * FROM schedule_deliveries'), []);
  assert.deepEqual(r.notifier.delivered, []);
});

test('SCHED-03 a question that a crash interrupts is asked again once and counts twice', bounded, async (t) => {
  const crash = new Error('interrupted after the question was authorized');
  let armed = false;
  const r = await hub(t, { engine: { checkpoint(name) { if (armed && name === 'llm.after_authorize') throw crash; } } });
  const http = await model(t, r);
  await r.receive({ subject: 'Report item' });
  http.reply = () => ({ body: answer({ noteworthy: true, text: 'Report section' }) });
  const asked = () => r.rows("SELECT count(*) AS n FROM audit_log WHERE event='llm.request' AND detail_json LIKE '%schedule%'")[0]?.n;
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  const before = http.requests.length;
  armed = true;
  await assert.rejects(r.run(), (error) => error === crash);
  await r.engine.stop();
  assert.equal(asked(), 1);
  const replacement = await createEngine({ ...r, zone: r.zone.read, http: r.net.transport });
  t.after(() => replacement.stop());
  await replacement.runOnce({ force: true });
  assert.equal(asked(), 2);
  assert.equal(http.requests.length, before + 1);
  assert.deepEqual(r.rows('SELECT state, attempts FROM schedule_runs'), [{ state: 'done', attempts: 2 }]);
  assert.equal(r.rows('SELECT run_id FROM schedule_sections').length, 1);
  assert.equal(r.rows('SELECT id FROM schedule_deliveries').length, 1);
});
