import assert from 'node:assert/strict';
import test from 'node:test';
import { mail } from '../support/mail.ts';
import { eventually } from '../support/system.ts';
import { answer } from './harness.ts';
import { hub } from './hub-harness.ts';
import { reportAccount } from './report-harness.ts';
import { hourly, minute, model } from './schedule-harness.ts';
import { bounded, sql } from './write-harness.ts';

test('SCHED-04 a manual run ignores a disabled and a broken account and fetches the healthy inbox immediately', bounded, async (t) => {
  const r = await hub(t);
  const broken = await reportAccount(t, r, 'broken');
  const disabled = await reportAccount(t, r, 'disabled');
  broken.server.password = 'fixture rejected credentials';
  await r.engine.runOnce({ force: true });
  using db = sql(r.home);
  db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').run(disabled.config.id);
  const disabledBefore = disabled.server.commands.length;
  const brokenBefore = broken.server.commands.length;
  r.services.schedules.add(hourly);
  await r.clock.jump(1000);
  r.server.inbox.append(mail({ subject: 'Before the next poll' }), { internalDate: r.clock.now() });
  const { runId } = r.services.schedules.run(hourly.id);
  await r.engine.start();
  await eventually(() => r.rows('SELECT state FROM schedule_runs WHERE id=?', runId)[0]?.state === 'done', 4000, 'fresh manual run');
  const report = r.services.schedules.get(hourly.id).lastRun!;
  assert.match(report.sections.find(({ accountId }) => accountId === r.account.id)!.text, /Before the next poll/);
  assert.ok(report.sections.some(({ accountId }) => accountId === 'broken'));
  assert.ok(!report.sections.some(({ accountId }) => accountId === 'disabled'));
  assert.equal(disabled.server.commands.length, disabledBefore);
  assert.equal(broken.server.commands.length, brokenBefore);
});

test('SCHED-04 a slow report question leaves account sync and alert delivery free to progress', bounded, async (t) => {
  const r = await hub(t);
  const http = await model(t, r);
  await r.receive({ subject: 'Initial report item' });
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  http.reply = async (request) => {
    if (!request.body.includes('noteworthy')) return { body: answer() };
    await release.promise;
    return { body: answer({ noteworthy: true, text: 'Finished section' }) };
  };
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  await r.engine.start();
  await eventually(() => http.requests.some(({ body }) => body.includes('noteworthy')), 5000, 'held report question');
  r.server.inbox.append(mail({ subject: 'Alert during report' }), { internalDate: r.clock.now() });
  await r.clock.advance(3 * minute);
  await eventually(() => r.notifier.delivered.some(({ title, body }) => (title + body).includes('Alert during report')), 5000, 'new mail alert while report is held');
  assert.equal(r.rows('SELECT state FROM schedule_runs')[0]?.state, 'running');
  release.resolve();
  await eventually(() => r.rows('SELECT state FROM schedule_runs')[0]?.state === 'done', 5000, 'released report');
});

test('SCHED-04 a blocked sync cannot postpone the report beyond two minutes', bounded, async (t) => {
  const r = await hub(t);
  await r.receive({ subject: 'Already available report item' });
  await r.clock.advance(1000);
  r.server.inbox.append(mail({ subject: 'Held source fetch' }), { internalDate: r.clock.now() });
  const release = Promise.withResolvers<void>();
  let held = false;
  t.after(() => release.resolve());
  r.server.fault = ({ name, args }) => {
    if (name !== 'UID FETCH' || !/BODY\.PEEK/i.test(args)) return undefined;
    held = true;
    return { kind: 'wait', until: release.promise };
  };
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  await r.engine.start();
  await eventually(() => held && r.rows('SELECT state FROM schedule_runs')[0]?.state === 'running', 4000, 'sync wait started');
  await r.clock.advance(119_000);
  assert.equal(r.rows('SELECT state FROM schedule_runs')[0]?.state, 'running');
  await r.clock.advance(1000);
  await eventually(() => r.rows('SELECT state FROM schedule_runs')[0]?.state === 'done', 3000, 'two-minute freshness cutoff');
  assert.match(r.services.schedules.get(hourly.id).lastRun!.sections[0]!.text, /Already available report item/);
  assert.deepEqual(r.rows("SELECT id FROM messages WHERE subject='Held source fetch'"), []);
  release.resolve();
});

test('SCHED-04 sync --once processes a queued run, refreshes its inbox and delivers before exit', bounded, async (t) => {
  const { createKeychainStore } = await import('../../src/credentials/keychain.ts');
  const { join } = await import('node:path');
  const { readFileSync } = await import('node:fs');
  const { runCli, tempDir, tempKeychain } = await import('../support/system.ts');
  const { isolatedEnv } = await import('./write-mcp-harness.ts');
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await hub(t, { services: { credentials }, engine: { credentials } });
  r.services.schedules.add({ ...hourly, always: true });
  r.services.schedules.run(hourly.id);
  r.server.inbox.append(mail({ subject: 'Arrived before sync --once' }), { internalDate: r.clock.now() });
  const output = join(tempDir(t), 'notifications.jsonl');
  const env = { ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain, MAILTRIX_NOTIFIER: `file:${output}` };
  await r.engine.stop();
  const sync = await runCli(env, ['sync', '--once', '--json']);
  assert.equal(sync.code, 0, sync.stderr);
  assert.ok(r.rows("SELECT id FROM messages WHERE subject='Arrived before sync --once'").length);
  assert.equal(r.services.schedules.get(hourly.id).lastRun?.state, 'done');
  assert.match(readFileSync(output, 'utf8'), /"kind":"report"/);
});
