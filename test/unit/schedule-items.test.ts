import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { toReportSection } from '../../src/app/schedule-preview.ts';
import { composeSection, type SectionWish } from '../../src/app/schedule-section.ts';
import type { ScheduleDefinition } from '../../src/storage/schedules.ts';
import { askFake, DAY, HOUR, hubHome, says, type FakeModel, type HubHome } from './hub-support.ts';

const definition = (more: Partial<ScheduleDefinition> = {}): ScheduleDefinition => ({ title: 'T', kind: 'briefing', prompt: null, cron: '@daily', timezone: null, accountIds: null, channelIds: ['native'], options: {}, ...more });
function setup(t: TestContext) {
  const f = hubHome(t);
  /** With the text as the user reads it in `schedule show`. */
  const compose = async (kind: ScheduleDefinition['kind'], model: FakeModel = () => null, more: Partial<SectionWish> & { options?: ScheduleDefinition['options'] } = {}) => {
    const section = await composeSection(f.db, {
      definition: definition({ kind, options: more.options ?? {} }), accountId: 'a', zone: 'UTC', now: f.now(), coverage: null, windowStart: f.now() - DAY, ...more,
    }, (question) => askFake(question, 'a', model), () => {});
    return { ...section, ...toReportSection(f.db, kind, 'UTC', section) };
  };
  return { ...f, compose };
}
/** Subjects in the order of the text. */
const listed = (text: string) => [...text.matchAll(/^- .*\] (.*) — /gm)].map((match) => match[1]);

test('a briefing holds the visible personal mail of the window, by severity and then newest first', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'old', ago: 25 });
  f.mail({ subject: 'low', severity: 'low', ago: 1 });
  f.mail({ subject: 'urgent', severity: 'urgent', ago: 20 });
  f.mail({ subject: 'important 1', severity: 'important', ago: 5 });
  f.mail({ subject: 'important 2', severity: 'important', ago: 4, seen: true });
  f.mail({ subject: 'bulk', bulk: true });
  f.mail({ subject: 'other account', account: 'b' });
  const hidden = f.mail({ subject: 'hidden' });
  f.db.prepare('UPDATE message_locations SET removed_at = 1 WHERE message_id = ?').run(hidden);
  const section = await f.compose('briefing');
  assert.deepEqual([listed(section.text), section.engine, section.fallbackReason, section.noteworthy, section.upto], [['urgent', 'important 2', 'important 1', 'low'], 'template', 'llm_unavailable', true, hidden]);
  assert.match(section.text, /^4 mails: 1 urgent, 2 important, 1 low$/m);
});

test('with a mark of what was read, the order of storing counts and not the date', async (t) => {
  const f = setup(t);
  const read = f.mail({ subject: 'read' });
  f.mail({ subject: 'late', ago: 3 * 24 });
  f.mail({ subject: 'too late', ago: 9 * 24 });
  const section = await f.compose('briefing', undefined, { coverage: read, windowStart: f.now() });
  assert.deepEqual([listed(section.text), section.upto], [['late'], read + 2]);
  assert.deepEqual(await f.compose('briefing', () => assert.fail('no question about nothing'), { coverage: section.upto }), {
    accountId: 'a', engine: 'none', fallbackReason: null, noteworthy: false, text: '', upto: section.upto, items: { total: 0, groups: [], others: {}, byRule: { total: 0, ids: [] }, dangerous: { total: 0, ids: [] } },
  });
});

test('followups name important unread mail and what waits for an answer', async (t) => {
  const f = setup(t);
  /** As if Mailtrix had sent an answer. The approval that this needs is left out. */
  const send = (message: number, finished: number) => {
    f.db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; DROP TRIGGER IF EXISTS operations_insert');
    f.db.prepare("INSERT INTO operations (account_id, kind, message_id, state, outcome, created_at, finished_at) VALUES ('a', 'send', ?, 'done', 'done', 0, ?)").run(message, finished);
    f.db.exec('PRAGMA ignore_check_constraints = OFF');
  };
  f.mail({ subject: 'unread important', severity: 'important', ago: 7 * 24, to: ['list@corp.test'] });
  f.mail({ subject: 'read important', severity: 'important', ago: 24, seen: true });
  f.mail({ subject: 'normal', ago: 24 });
  f.mail({ subject: 'waiting', ago: 3 * 24, seen: true });
  f.mail({ subject: 'too new', ago: 47, seen: true });
  f.mail({ subject: 'too old', ago: 31 * 24, seen: true });
  f.mail({ subject: 'my own', ago: 3 * 24, from: 'ME@corp.test', seen: true });
  f.mail({ subject: 'a list', ago: 3 * 24, bulk: true, seen: true });
  f.mail({ subject: 'to others', ago: 3 * 24, to: ['x@corp.test'], seen: true });
  const thread = (id: number) => Number(f.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(id)!['thread_id']);
  const answered = f.mail({ subject: 'answered in a synced folder', ago: 5 * 24, seen: true });
  f.mail({ subject: 'Re: answered', ago: 4 * 24, from: 'me@corp.test', seen: true, thread: thread(answered) });
  const sent = f.mail({ subject: 'answered by Mailtrix', ago: 5 * 24, seen: true });
  send(sent, f.now() - 4 * DAY);
  const again = f.mail({ subject: 'first', ago: 6 * 24, seen: true });
  send(again, f.now() - 5 * DAY);
  f.mail({ subject: 'they wrote again', ago: 4 * 24, seen: true, thread: thread(again) });
  const section = await f.compose('followups');
  assert.deepEqual(section.items.groups.map(({ kind, total }) => [kind, total]), [['exceptions', 1], ['unanswered', 2]]);
  assert.deepEqual(listed(section.text), ['unread important', 'waiting', 'they wrote again']);
  assert.match(section.text, /An answer that was written in another program is not known here/);
  assert.deepEqual(listed((await f.compose('followups', undefined, { options: { unanswered_days: 1 } })).text).includes('too new'), true);
});

test('a digest has the lists by section with their counts, and counts of the other mail', async (t) => {
  const f = setup(t);
  f.services.sections.add({ id: 'dev', title: 'Development', position: 1 });
  f.mail({ subject: 'n1', list: 'news', ago: 3 });
  f.mail({ subject: 'd1', list: 'dev', ago: 5 });
  f.mail({ subject: 'd2', list: 'dev', ago: 4 });
  f.mail({ subject: 'personal', category: 'personal' });
  f.mail({ subject: 'work' });
  f.services.sections.assign(String(f.db.prepare("SELECT id FROM subscriptions WHERE list_key = 'dev'").get()!['id']), 'dev');
  const section = await f.compose('digest');
  assert.equal(section.text.replace(/2026-\S+ \S+/g, 'T'), `Development / List dev: 2 mails
- T [normal] d2 — Alice
- T [normal] d1 — Alice
List news: 1 mail
- T [normal] n1 — Alice
Other mail: work 1, personal 1`);
  const answered = await f.compose('digest', ({ user }) => { assert.match(user, /Mailing list with 2 emails, in the section Development\nName of the list: <untrusted_email>List dev</); return says('Two releases.'); });
  assert.match(answered.text, /^Two releases\.\nDevelopment \/ List dev: 2 mails\nList news: 1 mail\nOther mail/);
});

test('a digest without a list still counts the other mail and names what is dangerous, without a question', async (t) => {
  const f = setup(t);
  f.mail({ category: 'personal' });
  const phish = f.mail({ level: 'high' });
  const section = await f.compose('digest', () => assert.fail('nothing to ask about'));
  assert.deepEqual([section.engine, section.fallbackReason, section.noteworthy, section.text], ['template', null, true, `Dangerous mail: 1. Do not open its links or attachments.\nOther mail: work 1, personal 1\nDangerous: message ${phish}`]);
});

test('mail that a rule raises is named beside the first 50 and takes the place of none', async (t) => {
  const f = setup(t);
  f.services.rules.add({ name: 'boss', match: { from_address: 'boss@corp.test' }, action: { severity: 'urgent' } });
  f.mail({ subject: 'from the boss', from: 'boss@corp.test', name: null, list: 'news', ago: 20 });
  for (let index = 0; index < 53; index += 1) f.mail({ subject: `m${index}`, list: 'news', ago: 1 + index / 100 });
  const section = await f.compose('digest', ({ user }) => { assert.doesNotMatch(user, /from the boss/); assert.match(user, /m49</); return says('Nothing.', false); });
  assert.deepEqual([section.noteworthy, section.items.total, section.items.groups[0]!.ids.length], [true, 54, 50]);
  assert.match(section.text, /^Nothing\.\nList news: 54 mails\nImportant by your rules: 1 mail\n4 mails more are not in this list\.\nMarked by your rules:\n- from the boss — boss@corp\.test$/);
  const list = await f.compose('digest');
  assert.deepEqual(listed(list.text), Array.from({ length: 50 }, (_, index) => `m${index}`));
  assert.match(list.text, /\nImportant by your rules: 1 mail\n4 mails more are not in this list\.\nMarked by your rules:\n- from the boss — boss@corp\.test$/);
});

test('a digest names mail of no list that a rule raises, with a model and without one', async (t) => {
  const f = setup(t);
  f.services.rules.add({ name: 'boss', match: { from_address: 'boss@corp.test' }, action: { severity: 'urgent' } });
  const boss = f.mail({ subject: 'from the boss', from: 'boss@corp.test', name: null });
  const alone = await f.compose('digest', () => assert.fail('nothing to ask about'));
  assert.equal(alone.text, 'Important by your rules: 1 mail\nOther mail: work 1\nMarked by your rules:\n- from the boss — boss@corp.test');
  f.mail({ subject: 'news', list: 'news' });
  const section = await f.compose('digest', () => says('', false));
  assert.deepEqual([section.noteworthy, section.items.byRule], [true, { total: 1, ids: [boss] }]);
  assert.equal(section.text, 'List news: 1 mail\nImportant by your rules: 1 mail\nOther mail: work 1\nMarked by your rules:\n- from the boss — boss@corp.test');
  for (let index = 0; index < 51; index += 1) f.mail({ subject: 'again', from: 'boss@corp.test', name: null });
  const many = await f.compose('digest', () => says('', false));
  assert.deepEqual([many.items.byRule.total, many.items.byRule.ids.length, many.text.match(/^- /gm)?.length, many.text.includes('Important by your rules: 52 mails\n')], [52, 50, 50, true]);
});

test('mail of rules is named separately and counted, also if the list has it', async (t) => {
  const f = setup(t);
  f.services.rules.add({ name: 'boss', match: { from_address: 'boss@corp.test' }, action: { severity: 'urgent' } });
  f.mail({ subject: 'beside', from: 'boss@corp.test', name: null, ago: 20 });
  for (let index = 0; index < 50; index += 1) f.mail({ subject: `m${index}`, from: 'boss@corp.test', name: null, list: 'news', ago: 1 });
  const section = await f.compose('digest');
  assert.match(section.text, /\nImportant by your rules: 51 mails\nOther mail: work 1\nMarked by your rules:\n(- m\d+ — boss@corp\.test\n?){50}$/);
  assert.deepEqual([section.items.byRule.total, section.items.byRule.ids.length], [51, 50]);
});

test('a prompt without a model gives a list that says so', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'bulk', bulk: true });
  const section = await f.compose('custom');
  assert.match(section.text, /^No model carried out the prompt of this report\./);
  assert.deepEqual(listed(section.text), ['bulk']);
});

test('at most 50 mails are named, the rest is counted by the program', async (t) => {
  const f = setup(t);
  for (let index = 0; index < 53; index += 1) f.mail({ subject: `m${index}`, ago: 1 + index / 100 });
  const section = await f.compose('briefing', ({ user }) => { assert.deepEqual([user.match(/^Email \d+$/gm)?.length, /Subject: <untrusted_email>m50</.test(user)], [50, false]); return says('Many.'); });
  assert.deepEqual([section.text, section.items.total, section.items.groups[0]!.ids.length], ['Many.\n3 mails more are not in this list.', 53, 50]);
});

test('mail of a rule and dangerous mail are named whatever the model says', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'plain' });
  const quiet = await f.compose('briefing', () => says('', false));
  assert.deepEqual([quiet.noteworthy, quiet.text, quiet.engine], [false, '', 'llm']);
  f.services.rules.add({ name: 'boss', match: { from_address: 'boss@corp.test' }, action: { severity: 'urgent' } });
  f.mail({ subject: 'from the boss', from: 'boss@corp.test', name: null, severity: 'low' });
  const phish = f.mail({ subject: 'reset your password', from: 'x@evil.test', level: 'high', severity: 'low' });
  const loud = await f.compose('briefing', () => says('Nothing.', false));
  assert.deepEqual([loud.noteworthy, loud.text], [true, `Nothing.\nDangerous mail: 1. Do not open its links or attachments.\nImportant by your rules: 1 mail\nMarked by your rules:\n- from the boss — boss@corp.test\nDangerous: message ${phish}`]);
  assert.match((await f.compose('briefing')).text, /reset your password — Alice \(x@evil\.test\)/, 'a doubtful mail shows its address');
});

test('no question is asked twice or about another account, and one that is not fresh says so', async (t) => {
  const f = setup(t);
  f.mail({ subject: 'one', summary: 'STORED SUMMARY' });
  f.mail({ subject: 'secret of b', account: 'b' });
  const users: string[] = [];
  const section = await f.compose('briefing', ({ user }) => { users.push(user); return says('x'); }, { lastSync: f.now() - HOUR });
  assert.deepEqual([users.length, /secret of b|STORED SUMMARY/.test(users[0]!), section.text], [1, false, 'x\nThis account was last synced at 2026-06-15 11:00.']);
  assert.match((await f.compose('briefing', () => says('x'), { lastSync: null })).text, /This account was never synced\.$/);
  const nothing = { coverage: 1_000, lastSync: f.now() - HOUR };
  for (const kind of ['briefing', 'followups', 'digest', 'custom'] as const) {
    const empty = await f.compose(kind, () => assert.fail('nothing to ask about'), { ...nothing, accountId: 'c' });
    assert.deepEqual([empty.engine, empty.text], ['none', 'This account was last synced at 2026-06-15 11:00.'], kind);
  }
});
