import assert from 'node:assert/strict';
import test from 'node:test';
import { createQueries } from '../../src/app/queries.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { storedSections } from '../../src/app/read/sections.ts';
import { TriageStorage } from '../../src/storage/triage-store.ts';
import { Writer } from '../../src/storage/writer.ts';
import { applyRules } from '../../src/triage/rule-engine.ts';
import { loadSubject } from '../../src/storage/subjects.ts';
import { hubHome } from './hub-support.ts';

test('the own category goes before the model and the rules, and leaves severity and alerts alone', (t) => {
  const f = hubHome(t);
  const id = f.mail({ category: 'work', severity: 'low' });
  f.services.rules.add({ name: 'shop', match: { from_domain: 'example.test' }, action: { category: 'transactional' } });
  f.services.rules.add({ name: 'loud', match: { category: 'personal' }, action: { severity: 'urgent', mute: true } });
  const queries = createQueries(f.db, { clock: f.clock });
  const seen = () => { const { category, severity } = queries.classify_and_summarize({ message_id: String(id) }); return [category, severity, queries.list_unread({}).messages[0]!.category]; };
  assert.deepEqual(seen(), ['transactional', 'low', 'work']);
  f.services.mail.setCategory(String(id), 'personal');
  assert.deepEqual(seen(), ['personal', 'low', 'personal']);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM notifications').get()!['n'], 0);
  f.services.mail.setCategory(String(id), null);
  assert.deepEqual(seen(), ['transactional', 'low', 'work']);
  assert.deepEqual(f.rows("SELECT actor, message_id, json_extract(detail_json, '$.category') FROM audit_log WHERE event = 'message.categorized' ORDER BY id"), [`cli ${id} personal`, `cli ${id} -`]);
});

test('rules read the own category, and a new triage keeps it', async (t) => {
  const f = hubHome(t);
  const id = f.mail({ category: 'work', list: 'news.test' });
  f.services.sections.add({ id: 'fun', title: 'Fun' });
  f.services.rules.add({ name: 'fun', match: { category: 'social' }, action: { digest_section: 'fun' } });
  assert.equal(storedSections(f.db)(1), null);
  f.services.mail.setCategory(String(id), 'social');
  assert.equal(storedSections(f.db)(1)?.id, 'fun');
  assert.equal(applyRules([], loadSubject(f.db, id)!, 'work', 'social').category, 'social');
  const store = new TriageStorage(f.db, new Writer(f.db, () => {}), () => f.clock.now(), () => false);
  await store.commit({ id: 'a', generation: 'g-a' }, id, null, () => ({ engine: 'llm', category: 'promotion', severity: 'low', summary: 's' as never, reason: 'r' as never, fallbackReason: null, mute: false, stormExempt: false, hidden: false }));
  assert.deepEqual(f.rows('SELECT category, user_category, severity FROM triage_results'), ['promotion social low']);
});

test('only a message that was sorted can have one, and only a known one', (t) => {
  const f = hubHome(t);
  const waiting = f.mail({ waiting: true });
  const failed = (run: () => void) => { try { run(); return 'done'; } catch (error) { return (error as MailtrixError).code; } };
  assert.equal(failed(() => f.services.mail.setCategory(String(waiting), 'work')), 'conflict');
  assert.equal(failed(() => f.services.mail.setCategory('999', 'work')), 'not_found');
  assert.equal(failed(() => f.services.mail.setCategory(String(f.mail()), 'cats' as never)), 'invalid_input');
  assert.deepEqual(f.rows("SELECT count(*) FROM audit_log WHERE event = 'message.categorized'"), ['0']);
});
