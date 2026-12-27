import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { SecurityLevel } from '../../src/domain/contracts/enums.ts';
import type { Rule, TriageSubject } from '../../src/triage/rule-engine.ts';
import { hidesAlert } from '../../src/triage/suppression.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { imapHome } from './support.ts';

const subject = (level: SecurityLevel = 'none'): TriageSubject => ({
  accountId: 'a', accountAddress: 'me@corp.test', subject: 'Build passed', fromName: null, fromAddress: 'ci@x.test', to: [], bodyText: '', bodyMain: '',
  isBulk: false, hasAttachment: false, security: { level, codes: [], verifiedAuthentication: [] }, priority: null, listKey: null, threadSeverity: null, threadFlagged: false,
});
const rule = (match: Rule['match'], action: Rule['action'], enabled = true): Rule => ({ name: 'r', enabled, match, action });
const answer = { category: 'transactional', notify: false } as const;

test('only an instructed model hides an alert, never against a rule or a security signal', () => {
  assert.equal(hidesAlert(subject(), [], answer, true), true);
  assert.equal(hidesAlert(subject(), [], answer, false), false);
  assert.equal(hidesAlert(subject(), [], null, true), false);
  assert.equal(hidesAlert(subject(), [], { category: 'transactional' }, true), false);
  assert.equal(hidesAlert(subject(), [], { category: 'transactional', notify: true }, true), false);
  for (const level of ['suspicious', 'high'] as const) assert.equal(hidesAlert(subject(level), [], answer, true), false, level);
  const passed = { subject_contains: 'passed' };
  for (const [rules, expected] of [
    [[rule(passed, { severity: 'important' })], false], [[rule(passed, { severity: 'urgent' })], false], [[rule(passed, { severity: 'normal' })], true], [[rule(passed, { mute: true })], true],
    [[rule(passed, { severity: 'urgent' }, false)], true], [[rule({ subject_contains: 'failed' }, { severity: 'urgent' })], true],
    [[rule(passed, { severity: 'low' }), rule(passed, { severity: 'important' })], false],
    // A rule sees the category that the mail ends up with.
    [[rule({ category: 'transactional' }, { severity: 'important' })], false], [[rule({ category: 'work' }, { severity: 'important' }), rule(passed, { category: 'work' })], false],
  ] as [Rule[], boolean][]) assert.equal(hidesAlert(subject(), rules, answer, true), expected, JSON.stringify(rules));
});

test('the question, its wire form and the stored alert follow the instructions of each attempt', async (t) => {
  const f = await imapHome(t);
  const mock = await MockHttpServer.start();
  t.after(() => mock.stop());
  await f.services.llm.add({ id: 'm', provider: 'anthropic', baseUrl: mock.url, model: 'x', runsLocally: true }, null);
  f.services.llm.assign('a', 'm');
  const { createHttpTransport } = await import('../../src/app/http.ts');
  const engine = await f.engine({ http: createHttpTransport() });
  await engine.runOnce({ force: true });
  const schemas: string[] = [];
  let status = 503;
  mock.reply = ({ body }) => {
    const { output_config: config, system } = JSON.parse(body) as { output_config: { format: { schema: { required: string[] } } }; system: string };
    schemas.push(`${config.format.schema.required.includes('notify')} ${system.includes('<user_instructions>')}`);
    if (status !== 200) { status = 200; writeFileSync(join(f.home, 'MAILTRIX.md'), 'Only notify me about failures.'); return { status: 503 }; }
    return { body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ category: 'transactional', severity: 'important', summary: 's', reason: 'r', notify: false }) }], stop_reason: 'end_turn' }) };
  };
  f.receive({ subject: 'Build passed', from: 'ci@corp.test' });
  await engine.runOnce({ force: true });
  assert.deepEqual(schemas, ['false false', 'true true'], 'the second attempt has the new text');
  assert.deepEqual(f.rows('SELECT t.severity, t.notify_suppressed, n.state, n.reason FROM triage_results t JOIN notifications n ON n.message_id = t.message_id'), ['important 1 suppressed instructions']);
  f.services.rules.add({ name: 'mute', match: { subject_contains: 'quiet' }, action: { mute: true } });
  f.services.rules.add({ name: 'hard', match: { subject_contains: 'deploy' }, action: { severity: 'important' } });
  f.receive({ subject: 'quiet one' });
  f.receive({ subject: 'deploy one' });
  await engine.runOnce({ force: true });
  assert.deepEqual(f.rows("SELECT m.subject, n.state, n.reason FROM notifications n JOIN messages m ON m.id = n.message_id WHERE m.subject <> 'Build passed' ORDER BY m.id").map((row) => row.replace(/ $/, '')), ['quiet one suppressed muted', 'deploy one sent']);
});
