import assert from 'node:assert/strict';
import test from 'node:test';
import { mail } from '../support/mail.ts';
import { hub } from './hub-harness.ts';
import { hourly, minute } from './schedule-harness.ts';
import { bounded } from './write-harness.ts';

test('SCHED-04 a queued run in one sync pass sees a newly arrived and triaged message', bounded, async (t) => {
  const r = await hub(t);
  await r.clock.advance(1000);
  r.server.inbox.append(mail({ subject: 'Fresh at run time' }), { internalDate: r.clock.now() });
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  const result = await r.engine.runOnce();
  assert.equal(result.accounts[0]?.ok, true);
  const report = r.services.schedules.get(hourly.id).lastRun;
  assert.equal(report?.state, 'done');
  assert.match(report?.sections[0]?.text ?? '', /Fresh at run time/);
  assert.equal(r.rows("SELECT t.message_id FROM triage_results t JOIN messages m ON m.id=t.message_id WHERE m.subject='Fresh at run time'").length, 1);
});

test('SCHED-05 manual reports repeat without taking coverage and a late stored item makes the next automatic report', bounded, async (t) => {
  const r = await hub(t);
  const schedules = r.services.schedules;
  schedules.add(hourly);
  await r.receive({ subject: 'First covered item' });
  for (let run = 0; run < 2; run++) {
    schedules.run(hourly.id);
    await r.run();
    assert.match(schedules.get(hourly.id).lastRun?.sections[0]?.text ?? '', /First covered item/);
    assert.deepEqual(r.rows('SELECT * FROM schedule_coverage'), []);
  }
  await r.clock.jump(60 * minute);
  await r.run();
  assert.match(schedules.get(hourly.id).lastRun?.sections[0]?.text ?? '', /First covered item/);
  const covered = r.rows('SELECT upto_message_id FROM schedule_coverage')[0]?.upto_message_id;
  r.server.inbox.append(mail({ subject: 'Late stored item', date: new Date(+r.clock.now() - 90 * minute) }), { internalDate: new Date(+r.clock.now() - 90 * minute) });
  await r.clock.jump(60 * minute);
  await r.run();
  const section = schedules.get(hourly.id).lastRun?.sections[0]?.text ?? '';
  assert.match(section, /Late stored item/);
  assert.doesNotMatch(section, /First covered item/);
  assert.ok(Number(r.rows('SELECT upto_message_id FROM schedule_coverage')[0]?.upto_message_id) > Number(covered));
});

for (const kind of ['briefing', 'followups', 'digest', 'custom'] as const) {
  test(`SCHED-05 ${kind} selects its own window and groups`, bounded, async (t) => {
    const r = await hub(t);
    r.services.rules.add({ name: 'Escalate', match: { subject_contains: 'Urgent exception' }, action: { severity: 'urgent' } });
    // Not an exception, and too new to be unanswered.
    r.services.rules.add({ name: 'Ordinary', match: { subject_contains: 'Personal marker' }, action: { severity: 'normal' } });
    await r.receive({ subject: 'Urgent exception marker second' });
    await r.receive({ subject: 'List topic marker', headers: ['List-Id: Fixture <fixture.example.test>', 'List-Unsubscribe: <mailto:fixture@example.test>'] });
    await r.receive({ subject: 'Personal marker' });
    const definition = { ...hourly, kind, ...(kind === 'custom' ? { prompt: 'Summarize all mail by topic.' } : {}) };
    r.services.schedules.add(definition);
    r.services.schedules.run(hourly.id);
    await r.run();
    const last = r.services.schedules.get(hourly.id).lastRun;
    assert.equal(last?.state, 'done');
    const section = last?.sections[0];
    assert.equal(section?.engine, 'template');
    const out = section?.text ?? '';
    if (kind === 'briefing' || kind === 'followups' || kind === 'custom') assert.match(out, /Urgent exception marker second/);
    if (kind === 'briefing' || kind === 'followups') assert.doesNotMatch(out, /List topic marker/);
    if (kind === 'briefing' || kind === 'custom') assert.match(out, /Personal marker/);
    if (kind === 'followups') assert.doesNotMatch(out, /Personal marker/);
    if (kind === 'digest') assert.match(out, /fixture|list|newsletter/i);
  });
}

test('SCHED-06 noteworthy false cannot hide hard rule items or dangerous mail', bounded, async (t) => {
  const { model, question } = await import('./schedule-harness.ts');
  const { answer } = await import('./harness.ts');
  const r = await hub(t);
  const http = await model(t, r);
  r.services.rules.add({ name: 'Urgent by rule', match: { subject_contains: 'Hard rule item' }, action: { severity: 'urgent' } });
  await r.receive({ subject: 'Hard rule item' });
  const dangerous = await r.receive({ subject: 'Dangerous item', text: 'Dangerous body marker', attachments: [{ name: 'exec.exe' }] });
  http.reply = () => ({ body: answer({ noteworthy: false, text: 'Nothing here' }) });
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  await r.run();
  const report = r.services.schedules.get(hourly.id).lastRun;
  assert.equal(report?.state, 'done');
  const section = report?.sections[0]?.text ?? '';
  assert.match(section, /Hard rule item/);
  assert.ok(section.includes(dangerous.id));
  assert.doesNotMatch(question(http.requests.at(-1)!.body).user, /Dangerous body marker/);
});

for (const condition of ['no model', 'daily limit', 'bad answer', 'not noteworthy'] as const) {
  test(`SCHED-06 handles ${condition} in a custom report`, bounded, async (t) => {
    const { model } = await import('./schedule-harness.ts');
    const { answer } = await import('./harness.ts');
    const r = await hub(t);
    const http = condition === 'no model' ? null : await model(t, r, condition === 'daily limit' ? { dailyLimit: 1 } : {});
    await r.receive({ subject: 'Ordinary status marker' });
    const before = http?.requests.length ?? 0;
    if (http) http.reply = () => ({ body: answer(condition === 'bad answer' ? { bad: 'schema' } : { noteworthy: false, text: 'No exceptions' }) });
    r.services.schedules.add({ ...hourly, kind: 'custom', prompt: 'Summarize urgent work.' });
    r.services.schedules.run(hourly.id);
    await r.run();
    const result = r.services.schedules.get(hourly.id).lastRun;
    if (condition === 'not noteworthy') {
      assert.deepEqual([result?.state, result?.reason], ['skipped', 'not_noteworthy']);
      assert.equal(r.notifier.delivered.filter(({ kind }) => kind === 'report').length, 0);
    } else {
      assert.equal(result?.sections[0]?.engine, 'template');
      assert.match(result?.sections[0]?.text ?? '', /Ordinary status marker/);
      if (condition === 'daily limit') assert.equal(http?.requests.length, before);
    }
  });
}

test('SCHED-05 the section cap counts omitted mail and coverage prevents it from coming back', bounded, async (t) => {
  const { model, question } = await import('./schedule-harness.ts');
  const { answer } = await import('./harness.ts');
  const r = await hub(t, { startMs: Date.parse('2026-06-15T12:10:00Z') });
  const http = await model(t, r, { dailyLimit: 100 });
  http.reply = (request) => ({ body: answer(request.body.includes('noteworthy') ? { noteworthy: true, text: 'Report text' } : undefined) });
  r.services.schedules.add(hourly);
  for (let index = 0; index < 53; index++) {
    const at = new Date(+r.clock.now() + index + 1);
    r.server.inbox.append(mail({ subject: `Numbered item ${String(index).padStart(3, '0')}`, date: at }), { internalDate: at });
  }
  await r.clock.jump(49 * minute);
  await r.run();
  await r.clock.jump(minute);
  await r.run();
  const questions = () => http.requests.filter(({ body }) => body.includes('noteworthy'));
  assert.equal(questions().length, 1);
  const user = question(questions()[0]!.body).user;
  assert.equal(new Set(user.match(/Numbered item \d{3}/g)).size, 50);
  assert.match(user, /Numbered item 052/);
  assert.doesNotMatch(user, /Numbered item 00[0-2]/);
  const section = r.services.schedules.get(hourly.id).lastRun?.sections[0]?.text ?? '';
  assert.match(section, /\b3\b/);
  await r.clock.jump(60 * minute);
  await r.run();
  assert.equal(questions().length, 1);
  assert.equal(r.services.schedules.get(hourly.id).lastRun?.reason, 'nothing_new');
});

test('SCHED-04 twelve slow account questions finish in one claim', bounded, async (t) => {
  const { mailboxServer, answer } = await import('./harness.ts');
  const { model } = await import('./schedule-harness.ts');
  const r = await hub(t);
  const accounts = [{ id: r.account.id, address: r.account.address, server: r.server }];
  for (let index = 1; index < 12; index++) {
    const { server, cert } = await mailboxServer(t);
    const id = `account-${index}`;
    const address = `${id}@example.test`;
    await r.services.accounts.add({ ...r.account, id, address, host: server.host, port: server.port, trustedCertPem: cert.cert }, r.password);
    accounts.push({ id, address, server });
  }
  await r.run();
  const http = await model(t, r, { dailyLimit: 100 });
  for (const { id } of accounts.slice(1)) r.services.llm.assign(id, 'model');
  await r.clock.advance(1000);
  for (const { id, address, server } of accounts) {
    server.inbox.append(mail({ subject: `Status of ${id}`, to: address, date: r.clock.now() }), { internalDate: r.clock.now() });
  }
  await r.run();
  http.reply = async () => {
    await r.clock.advance(55_000);
    return { body: answer({ noteworthy: true, text: 'Status received' }) };
  };
  const before = http.requests.length;
  r.services.schedules.add(hourly);
  r.services.schedules.run(hourly.id);
  await r.run();
  assert.equal(http.requests.length - before, 12);
  const report = r.services.schedules.get(hourly.id).lastRun;
  assert.equal(report?.state, 'done');
  assert.equal(report.sections.length, 12);
  assert.ok(report.sections.every(({ engine }) => engine === 'llm'));
  assert.deepEqual(r.rows('SELECT attempts FROM schedule_runs'), [{ attempts: 1 }]);
});
