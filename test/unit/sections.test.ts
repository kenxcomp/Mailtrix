import assert from 'node:assert/strict';
import test from 'node:test';
import { createQueries } from '../../src/app/queries.ts';
import { compareSections } from '../../src/digest/sections.ts';
import { mail } from '../support/mail.ts';
import { gmailHome } from './support.ts';

const HOUR = 3_600_000;

test('sections come by position, then id, and unsorted last', () => {
  const s = (id: string, position: number) => ({ id, title: id, position });
  const order = [null, s('b', 1), s('c', 0), s('a', 1)].sort(compareSections);
  assert.deepEqual(order.map((x) => x?.id ?? null), ['c', 'a', 'b', null]);
});

test('a manual section wins, else the rules decide by the newest visible message', async (t) => {
  const f = await gmailHome(t);
  const { sections, rules } = f.services;
  const send = (list: string, subject: string, ago: number) => f.gmail.deliver(
    mail({ subject, headers: [`List-Id: <${list}>`] }), { receivedAt: new Date(f.clock.now().getTime() - ago * HOUR) });
  send('one.test', 'plain', 3);
  const special = send('one.test', 'special', 2);
  send('two.test', 'plain', 1);
  const engine = await f.engine();
  await engine.runOnce();
  assert.throws(() => rules.add({ name: 'r', match: { subject_contains: 'special' }, action: { digest_section: 'news' } }), { code: 'invalid_input' });
  assert.throws(() => sections.add({ id: 'none', title: 'x' }), { code: 'invalid_input' });
  sections.add({ id: 'work', title: 'Work' });
  sections.add({ id: 'news', title: 'News', position: 1 });
  assert.throws(() => sections.add({ id: 'news', title: 'x' }), { code: 'conflict' });
  rules.add({ name: 'r', match: { subject_contains: 'special' }, action: { digest_section: 'news' } });
  assert.throws(() => rules.add({ name: 'r', match: { category: 'work' }, action: { category: 'other' } }), { code: 'invalid_input' });

  const queries = createQueries(f.db, { clock: f.clock });
  const listed = (section?: string) => queries.list_subscriptions({ ...(section ? { section } : {}), limit: 1 }).subscriptions.map((s) => `${s.list_key.replace(/<[^>]*>/g, '')}:${s.section?.id ?? '-'}`);
  assert.deepEqual([listed(), listed('news'), listed('none'), listed('work')], [['two.test:-'], ['one.test:news'], ['two.test:-'], []]);
  assert.throws(() => listed('nowhere'), { code: 'not_found' });
  assert.deepEqual(queries.list_digest_sections({}), {
    sections: [{ id: 'news', title: 'News', position: 1, subscription_count: 1, unread_count: 2 }, { id: 'work', title: 'Work', position: 1, subscription_count: 0, unread_count: 0 }],
    unsorted: { subscription_count: 1, unread_count: 1 },
  });
  const id = queries.list_subscriptions({ section: 'none' }).subscriptions[0]!.id;
  assert.throws(() => sections.remove('news'), { code: 'conflict' });
  assert.throws(() => sections.assign(id, 'nowhere'), { code: 'not_found' });
  assert.throws(() => sections.assign('999', 'work'), { code: 'not_found' });
  sections.assign(id, 'work');
  assert.deepEqual(queries.get_digest({}).subscriptions.map((s) => s.section?.id), ['news', 'work']);
  // Its newest visible message is another one now.
  f.gmail.remove(special.id);
  await engine.runOnce({ force: true });
  assert.deepEqual(listed('news'), []);
  sections.remove('work');
  assert.deepEqual(queries.list_digest_sections({}).unsorted.subscription_count, 2);
  assert.deepEqual(f.rows("SELECT json_extract(detail_json, '$.action') FROM audit_log WHERE event = 'digest.changed' ORDER BY id"), ['section.add', 'section.add', 'subscription.assign', 'section.remove']);
});

test('what rules know about the thread and the sender', async (t) => {
  const f = await gmailHome(t);
  const { rules } = f.services;
  rules.add({ name: 'first', match: { subject_contains: 'first' }, action: { severity: 'important' } });
  rules.add({ name: 'thread', match: { min_thread_severity: 'important', thread_flagged: true }, action: { severity: 'urgent' } });
  rules.add({ name: 'priority', match: { priority: 'high' }, action: { severity: 'low' } });
  const at = (minutes: number) => new Date(f.clock.now().getTime() - HOUR + minutes * 60_000);
  const first = f.gmail.deliver(mail({ subject: 'first' }), { labels: ['INBOX', 'STARRED'], receivedAt: at(1) });
  f.gmail.deliver(mail({ subject: 'reply', headers: ['Importance: high'] }), { threadId: first.threadId, receivedAt: at(2) });
  f.gmail.deliver(mail({ subject: 'other', headers: ['Importance: high'] }), { receivedAt: at(3) });
  await (await f.engine()).runOnce();
  assert.deepEqual(f.rows('SELECT m.subject, m.priority IS NOT NULL, r.severity FROM messages m JOIN triage_results r ON r.message_id = m.id ORDER BY m.id'), ['first 0 important', 'reply 1 urgent', 'other 1 low']);
});
