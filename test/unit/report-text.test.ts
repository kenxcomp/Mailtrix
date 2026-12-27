import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelContent, ChannelKind } from '../../src/domain/contracts/enums.ts';
import type { ScheduleKind } from '../../src/domain/contracts/hub-names.ts';
import type { ChannelConfig } from '../../src/domain/types.ts';
import { webhook } from '../../src/notify/channels/webhook.ts';
import { formatReport } from '../../src/notify/report.ts';
import { reportText, safeLine, type PartText } from '../../src/notify/report-text.ts';
import type { MailHead, SectionItems } from '../../src/schedule/items.ts';

const items = (more: Partial<SectionItems> = {}): SectionItems => ({ total: 2, groups: [{ kind: 'mail', total: 2, ids: [1, 2] }], others: {}, byRule: { total: 0, ids: [] }, dangerous: { total: 0, ids: [] }, ...more });
const head = (subject: string, more: Partial<MailHead> = {}): MailHead => ({ subject, fromName: 'Bob', fromAddress: 'bob@corp.test', security: { level: 'none', codes: [], verifiedAuthentication: [] }, ...more });
const part = (more: Partial<PartText> = {}): PartText => ({ label: 'Work', text: 'Model words.\n- a line', items: items(), heads: new Map([[1, head('Invoice')], [2, head('Lunch')]]), listNames: new Map(), ...more });
const report = (parts: PartText[], content: ChannelContent, { channel = 'webhook', kind = 'briefing', title = 'Morning' }: { channel?: ChannelKind; kind?: ScheduleKind; title?: string } = {}) =>
  formatReport({ runId: 7, scheduleId: 'daily', title, kind, createdAt: new Date(5), parts, zone: 'UTC' }, { id: 'hook', kind: channel, content } as ChannelConfig);

test('each channel gets only the text that it may show', () => {
  assert.equal(report([part(), part({ label: 'Home', items: items({ total: 0, groups: [], lastSync: 0 }), text: '' })], 'minimal').body, 'Work: 2 mails\n\nHome: nothing new\nThis account was last synced at 1970-01-01 00:00.');
  assert.equal(report([part()], 'metadata').body, 'Work: 2 mails\n- Invoice — Bob\n- Lunch — Bob');
  assert.equal(report([part()], 'full').body, 'Work:\nModel words.\n- a line');
  const lists = part({ items: items({ groups: [{ kind: 'list', listId: 3, section: 'News', total: 2, ids: [1, 2] }], dangerous: { total: 1, ids: [9] } }), listNames: new Map([[3, 'Weekly']]), heads: new Map([[2, head('Kept')]]) });
  assert.equal(report([lists], 'metadata', { kind: 'digest' }).body, 'Work: 2 mails from 1 mailing list, 1 dangerous\nNews / Weekly: 2 mails\n- Kept — Bob\nDangerous mail: 1. Do not open its links or attachments.\nDangerous: message 9');
  const raised = part({ items: items({ total: 60, others: { work: 1 }, byRule: { total: 3, ids: [2, 8, 9] } }), heads: new Map([[1, head('Invoice')], [2, head('Lunch')], [8, head('Fire http://x.test')]]) });
  assert.equal(report([raised], 'metadata').body, 'Work: 60 mails\n- Invoice — Bob\n- Lunch — Bob\nImportant by your rules: 3 mails\nOther mail: work 1\n58 mails more are not in this list.\nMarked by your rules:\n- Lunch — Bob\n- Fire [link] — Bob', 'mail that is gone is only counted');
  const others = part({ text: '', items: items({ total: 0, groups: [], others: { work: 2, personal: 1 } }) });
  assert.deepEqual((['minimal', 'metadata', 'full'] as const).map((content) => report([others], content, { kind: 'digest' }).body), [
    'Work: 0 mails from 0 mailing lists, 3 other mails', 'Work: 0 mails from 0 mailing lists, 3 other mails\nOther mail: work 2, personal 1', 'Work:\nOther mail: work 2, personal 1',
  ]);
  assert.equal(report([part(), part({ label: 'Home', text: '' })], 'full').body, 'Work:\nModel words.\n- a line\n\nHome:\nNothing noteworthy: 2 mails.');
  assert.equal(report([part({ items: items({ total: 0, groups: [], others: { work: 1 }, dangerous: { total: 1, ids: [9] } }) })], 'minimal', { kind: 'digest' }).body, 'Work: 0 mails from 0 mailing lists, 1 other mail, 1 dangerous');
});

test('the envelope: no account, no sound, and version 2 for a webhook', () => {
  const payload = report([part()], 'minimal', { title: `Morning\n\u202e${'x'.repeat(200)}` });
  assert.deepEqual([payload.id, payload.kind, payload.severity, payload.sound, payload.accountId, payload.accountLabel, payload.title.length, /[\n\u202e]/.test(payload.title)], ['report:7:hook', 'report', 'important', false, null, null, 120, false]);
  const body = JSON.parse(String(webhook.request(payload, { url: 'https://h.test/' }, {}, new Date(0)).body)) as Record<string, unknown>;
  assert.deepEqual(body, { version: 2, id: 'report:7:hook', kind: 'report', severity: 'important', account_id: null, account_label: null, title: payload.title, body: payload.body, created_at: 5 });
});

test('web addresses and control characters go, line by line', () => {
  assert.equal(safeLine('see https://evil.test/a?b=c, www.x.example or [pay](http://1.2.3.4/x) at evil.com.'), 'see [link], [link] or [pay]([link]) at [link].');
  assert.equal(safeLine('a\u001b[31m\u202eb  file.txt v1.2 bob.smith@corp.com'), 'a [31m b file.txt v1.2 bob.smith@corp.com'.replace('a [31m b', safeLine('a\u001b[31m\u202eb')));
  assert.equal(safeLine('https://a.com/x https://a.com'), '[link] [link]');
  assert.equal(report([part({ text: 'one https://a.com/x\r\ntwo' })], 'full').body, 'Work:\none [link]\ntwo');
});

test('texts share the room equally, unused room goes to the others, and a cut is marked', () => {
  const long = 'word '.repeat(400).trim();
  const share = (texts: string[], room: number) => reportText(texts.map((title) => ({ title, detail: [], counts: [], names: [] })), '|', room);
  const shared = share([long, 'short', long], 1_000).split('|');
  assert.equal(shared[1], 'short');
  for (const text of [shared[0]!, shared[2]!]) assert.ok(text.length > 480 && text.length <= 497 && text.endsWith('word […]'), text.slice(-20));
  assert.equal(share(['a', 'b'], 3), 'a|b');
  for (const [channel, limit] of [['telegram', 4_000], ['feishu', 4_000], ['webhook', 8_000]] as const) {
    const { title, body } = report([part({ text: `${long}\n`.repeat(9) }), part({ text: '好😀'.repeat(4_000) })], 'full', { channel });
    const { length } = `${title}\n${body}`;
    assert.ok(length <= limit && length > limit - 100 && body.isWellFormed(), `${channel} ${length}`);
    assert.equal(body.match(/\[…\]/g)?.length, 2);
  }
});

test('a long list or answer never pushes out the facts of the program', () => {
  const ids = Array.from({ length: 50 }, (_, index) => index + 1);
  const heads = new Map([...ids.map((id) => [id, head('n'.repeat(90))] as const), [50, head('BOSS')]]);
  const long = part({
    heads, listNames: new Map([[3, 'Weekly']]), text: ids.map(() => `- ${'n'.repeat(90)}`).join('\n'),
    items: items({ total: 53, groups: [{ kind: 'list', listId: 3, section: null, total: 53, ids }], others: { work: 1 }, byRule: { total: 1, ids: [50] }, dangerous: { total: 60, ids: ids.map((id) => 1_000_000 + id) }, lastSync: 0 }),
  });
  const counts = ['Dangerous mail: 60. Do not open its links or attachments.', 'Important by your rules: 1 mail', 'This account was last synced at 1970-01-01 00:00.', 'Other mail: work 1', '3 mails more are not in this list.'].join('\n');
  for (const content of ['metadata', 'full'] as const) for (const count of [1, 3, 8]) for (const [channel, limit] of [['telegram', 4_000], ['feishu', 4_000], ['webhook', 8_000]] as const) {
    const { title, body } = report(Array.from({ length: count }, () => long), content, { channel, kind: 'digest' });
    assert.ok(`${title}\n${body}`.length <= limit);
    assert.equal(body.split(`\n${counts}\nMarked by your rules:\n- BOSS — Bob\nDangerous: message 1000001,`).length - 1, count, `${channel} ${content} ${count}`);
  }
  assert.match(report([long], 'full', { channel: 'native', kind: 'digest' }).body, /^Work: Dangerous mail: 60\. .* Important by your rules: 1 mail This account was last synced at .* \[…\] mailtrix schedule show daily$/);
  // Many facts leave room for the answer, and their number survives.
  const raised = Array.from({ length: 50 }, (_, index) => index + 1);
  const many = report([part({ text: 'word '.repeat(700).trim(), heads: new Map(raised.map((id) => [id, head('b'.repeat(90))])), items: items({ byRule: { total: 90, ids: raised } }) })], 'full', { channel: 'telegram' }).body;
  assert.match(many, /^Work:\n(word ){300}[^]*\[…\]\nImportant by your rules: 90 mails\nMarked by your rules:\n- b{90} — Bob\n[^]*\[…\]$/);
  assert.equal(report([part({ text: 'x', items: items({ dangerous: { total: 1, ids: [9] } }) })], 'full').body, 'Work:\nx\nDangerous mail: 1. Do not open its links or attachments.\nDangerous: message 9', 'nothing is moved if all of it fits');
});

test('every channel says that an account without new mail could not be synced', () => {
  for (const [lastSync, line] of [[0, 'This account was last synced at 1970-01-01 00:00.'], [null, 'This account was never synced.']] as const) {
    const empty = part({ label: 'Home', text: '', heads: new Map(), items: items({ total: 0, groups: [], lastSync }) });
    for (const content of ['minimal', 'metadata', 'full'] as const) for (const channel of ['native', 'webhook', 'telegram', 'feishu'] as const) {
      const { body } = report([part({ text: 'x' }), empty], content, { channel });
      assert.ok(body.includes(line), `${content} ${channel}: ${body}`);
      assert.match(body, /[Nn]othing new/);
    }
  }
});

test('the native channel shows one line and where the rest is', () => {
  const short = report([part()], 'metadata', { channel: 'native' });
  assert.equal(short.body, 'Work: 2 mails - Invoice — Bob - Lunch — Bob mailtrix schedule show daily');
  const { body } = report([part({ text: 'word '.repeat(300) })], 'full', { channel: 'native' });
  assert.ok(body.length <= 240 && body.endsWith(' […] mailtrix schedule show daily') && !body.includes('\n'), body);
});
