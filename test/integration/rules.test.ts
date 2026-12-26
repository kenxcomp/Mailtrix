import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuleMatch } from '../../src/domain/contracts/schemas.ts';
import { bounded, completed, cycle, mockModel, rig, answer, type Rig } from './harness.ts';

const cases: Array<{
  field: string;
  match: RuleMatch;
  seed?: (r: Rig) => void;
  pair: (r: Rig) => void;
}> = [
  { field: 'from_name_contains', match: { from_name_contains: 'aLiCe' }, pair(r) {
    r.append('matches'); r.append('misses', { from: 'Bob Example <alice@example.test>' });
  } },
  { field: 'keywords_any', match: { keywords_any: ['first clue', 'second clue'] }, pair(r) {
    r.append('matches', { text: 'includes SECOND CLUE' }); r.append('misses', { text: 'neither expression' });
  } },
  { field: 'category', match: { category: 'newsletter' }, pair(r) {
    r.append('matches', { headers: ['List-Id: News <news.example.test>'] }); r.append('misses');
  } },
  { field: 'security_codes_any', match: { security_codes_any: ['auth_fail', 'hidden_text'] }, pair(r) {
    r.append('matches', { html: '<p>visible</p><p hidden>hidden</p>' }); r.append('misses');
  } },
  { field: 'list_key', match: { list_key: 'NEWS.EXAMPLE.TEST' }, pair(r) {
    r.append('matches', { headers: ['List-Id: News <news.example.test>'] });
    r.append('misses', { headers: ['List-Id: Other <other.example.test>'] });
  } },
  { field: 'priority', match: { priority: 'high' }, pair(r) {
    r.append('matches', { headers: ['Importance: high', 'X-Priority: 5'] });
    r.append('misses', { headers: ['Importance: normal', 'X-Priority: 1'] });
    r.append('absent header');
  } },
  { field: 'min_thread_severity', match: { min_thread_severity: 'important' }, seed(r) {
    r.append('earlier', { messageId: '<earlier@example.test>' });
    r.append('unimportant', { messageId: '<low@example.test>', to: 'elsewhere@example.test' });
  }, pair(r) {
    r.append('matches', { references: ['<earlier@example.test>'] });
    r.append('misses', { references: ['<low@example.test>'] });
  } },
  { field: 'thread_flagged', match: { thread_flagged: true }, seed(r) {
    r.append('earlier', { messageId: '<earlier@example.test>' }).flags.add('\\Flagged');
  }, pair(r) {
    r.append('matches', { references: ['<earlier@example.test>'] }); r.append('misses');
  } },
];

for (const { field, match, seed, pair } of cases) {
  test(`RULE-01 ${field} matches only the intended mail and combines with an existing field`, bounded, async (t) => {
    const r = await rig(t);
    const engine = await r.engine();
    await cycle(engine);
    if (seed) {
      seed(r);
      await cycle(engine);
      await r.clock.advance(1000);
    }
    r.services.rules.add({ name: 'narrow', match: { ...match, from_domain: 'example.test' }, action: { severity: 'urgent' } });
    pair(r);
    r.append('wrong sender', { from: 'Alice <alice@different.test>', headers: ['Importance: high', 'List-Id: <news.example.test>'],
      html: '<p>second clue</p><span hidden>hidden</span>', references: ['<earlier@example.test>'] });
    await cycle(engine);
    assert.deepEqual(completed(r).filter(({ severity }) => severity === 'urgent').map(({ subject }) => subject), ['matches']);
  });
}

test('RULE-02 category precedence, model-category mute and an earlier result in the same batch', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  model.reply = () => ({ body: answer({ category: 'social', severity: 'important', summary: 'summary', reason: 'reason' }) });
  assert.throws(() => r.services.rules.add({ name: 'cycle', match: { category: 'social' }, action: { category: 'work' } }), { code: 'invalid_input' });
  r.services.rules.add({ name: 'mute social', match: { category: 'social' }, action: { mute: true } });
  r.services.rules.add({ name: 'urgent work', match: { category: 'work' }, action: { severity: 'urgent' } });
  r.services.rules.add({ name: 'old field sets category', match: { subject_contains: 'earlier' }, action: { category: 'work' } });
  r.services.rules.add({ name: 'reply to urgent', match: { min_thread_severity: 'urgent' }, action: { category: 'personal', severity: 'urgent' } });
  const engine = await r.engine();
  await cycle(engine);
  r.append('earlier', { messageId: '<parent@example.test>' });
  await r.clock.advance(1000);
  r.append('reply', { references: ['<parent@example.test>'] });
  r.append('model decides');
  await cycle(engine);
  assert.deepEqual(completed(r).map(({ subject, category, severity }) => ({ subject, category, severity })), [
    { subject: 'earlier', category: 'work', severity: 'urgent' },
    { subject: 'model decides', category: 'social', severity: 'important' },
    { subject: 'reply', category: 'personal', severity: 'urgent' },
  ]);
  assert.deepEqual(r.rows("SELECT m.subject FROM notifications n JOIN messages m ON m.id=n.message_id WHERE n.state='sent'"), [{ subject: 'earlier' }]);
});

test('RULE-03 priority alone does not alter default results or enter a model request', bounded, async (t) => {
  const r = await rig(t);
  const model = await mockModel(t, r);
  const engine = await r.engine();
  await cycle(engine);
  r.append('baseline');
  r.append('claimed priority', { headers: ['Importance: high', 'X-Priority: 1 priority-header-canary'] });
  await cycle(engine);
  assert.equal(model.requests.length, 2);
  assert.doesNotMatch(model.requests[0]!.body + model.requests[1]!.body, /importance|priority-header-canary|x-priority/i);
  assert.deepEqual(r.rows('SELECT subject, priority FROM messages ORDER BY subject'), [
    { subject: 'baseline', priority: null }, { subject: 'claimed priority', priority: 'high' },
  ]);
  assert.deepEqual(completed(r).map(({ category, severity }) => [category, severity]), [['work', 'important'], ['work', 'important']]);
});
