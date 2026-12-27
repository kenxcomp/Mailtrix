import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpTransport } from '../../src/app/http.ts';
import type { EngineCheckpoint } from '../../src/app/engine.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { eventually } from '../support/system.ts';
import { imapHome } from './support.ts';

const HOUR = 3_600_000;

/** An IMAP account with a model, in an engine as the daemon has it. */
async function setup(t: test.TestContext) {
  const f = await imapHome(t);
  const mock = await MockHttpServer.start();
  t.after(() => mock.stop());
  await f.services.llm.add({ id: 'm', provider: 'anthropic', baseUrl: mock.url, model: 'x', runsLocally: true }, null);
  f.services.llm.assign('a', 'm');
  const reports: string[] = [];
  mock.reply = ({ body }) => {
    const { system, messages } = JSON.parse(body) as { system: string; messages: { content: unknown }[] };
    const isReport = system.includes('"noteworthy"');
    if (isReport) reports.push(JSON.stringify(messages[0]!.content));
    const answer = isReport ? { noteworthy: true, text: 'All of it.' } : { category: 'work', severity: 'normal', summary: 's', reason: 'r' };
    return { body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(answer) }], stop_reason: 'end_turn' }) };
  };
  const engine = (checkpoint: (name: EngineCheckpoint, context: { accountId: string; scheduleId?: string }) => void = () => {}) => f.engine({ http: createHttpTransport(), checkpoint });
  f.services.schedules.add({ id: 'r', kind: 'briefing', cron: '@hourly' });
  return { ...f, reports, engine, runs: () => f.rows('SELECT trigger, state, attempts FROM schedule_runs ORDER BY id') };
}

test('one pass syncs the accounts of a waiting run, whatever their poll interval, and then makes the report', async (t) => {
  const f = await setup(t);
  const seen: string[] = [];
  const engine = await f.engine((name, { accountId, scheduleId }) => { if (name.startsWith('schedule.')) seen.push(`${name} ${accountId} ${scheduleId}`); });
  await engine.runOnce();
  f.receive({ subject: 'Just now' });
  assert.deepEqual((await engine.runOnce()).accounts, []);
  assert.deepEqual([f.runs(), f.reports.length], [[], 0]);
  f.services.schedules.run('r');
  assert.equal((await engine.runOnce()).accounts.length, 1);
  assert.deepEqual([f.runs(), f.reports.length, /Just now/.test(f.reports[0]!)], [['manual done 1'], 1, true]);
  assert.deepEqual(seen, ['schedule.claimed  r', 'schedule.section_done a r', 'schedule.before_commit  r', 'schedule.after_commit  r']);
  assert.deepEqual(f.rows("SELECT account_id, json_extract(detail_json, '$.purpose') FROM audit_log WHERE event = 'llm.request' ORDER BY id DESC LIMIT 1"), ['a schedule']);
});

test('a daemon makes the report on time, and one that runs by hand soon', async (t) => {
  const f = await setup(t);
  const engine = await f.engine();
  await engine.start();
  await eventually(() => f.status() === 'ok -');
  f.receive({ subject: 'Overnight' });
  await f.clock.advance(HOUR);
  await eventually(async () => { await f.clock.advance(1_000); return f.runs()[0] === 'cron done 1'; });
  assert.match(f.reports[0]!, /Overnight/);
  f.receive({ subject: 'Meanwhile' });
  f.services.schedules.run('r');
  await eventually(async () => { await f.clock.advance(1_000); return f.runs()[1] === 'manual done 1'; });
});

test('a crash at every point leads to one run and asks no stored section again', async (t) => {
  for (const [point, questions, attempts] of [['schedule.claimed', 1, 2], ['schedule.section_done', 1, 2], ['schedule.before_commit', 1, 2], ['schedule.after_commit', 1, 1]] as const) {
    const f = await setup(t);
    let isArmed = true;
    const first = await f.engine((name) => { if (name === point && isArmed) { isArmed = false; throw new Error('crash'); } });
    f.receive({ subject: 'One' });
    f.services.schedules.run('r');
    await assert.rejects(first.runOnce(), /crash/);
    await (await f.engine()).runOnce({ force: true });
    assert.deepEqual([f.runs(), f.reports.length, f.rows('SELECT count(*) FROM schedule_deliveries')], [[`manual done ${attempts}`], questions, ['1']], point);
  }
});
