import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCommand, USAGE } from '../../src/chat/command-parser.ts';
import { filterReply } from '../../src/chat/output-filter.ts';
import { CHAT_COMMANDS } from '../../src/domain/contracts/chat-names.ts';

const parse = (text: string) => parseCommand(text, 'fixture_bot');
const step = (value: object) => ({ does: 'step', step: value });
const proposal = (value: object) => step({ step: 'propose', proposal: value });

test('every command gives the step that a model would have to take', () => {
  for (const [text, expected] of [
    ['/help', { does: 'help' }], ['/start', { does: 'help' }], [' /HELP@Fixture_Bot ', { does: 'help' }], ['/account', { does: 'account', id: null }], ['/account b', { does: 'account', id: 'b' }],
    ['/cancel', { does: 'cancel' }], ['/status', { does: 'status' }], ['/unread', step({ step: 'list_mail' })], ['/search the big plan', step({ step: 'search_mail', query: 'the big plan' })],
    ['/show M2', step({ step: 'show_mail', mail: 'm2' })], ['/draft', step({ step: 'show_draft' })], ['/new x@a.test, y@b.test', { does: 'draft', kind: 'new', to: ['x@a.test', 'y@b.test'] }],
    ['/reply m1', { does: 'draft', kind: 'reply', mail: 'm1' }], ['/reply m1 all', { does: 'draft', kind: 'reply_all', mail: 'm1' }], ['/forward m3 x@a.test', { does: 'draft', kind: 'forward', mail: 'm3', to: ['x@a.test'] }],
    ['/to x@a.test', step({ step: 'revise_draft', to: ['x@a.test'] })], ['/cc none', step({ step: 'revise_draft', cc: [] })], ['/subject  A new  one ', step({ step: 'revise_draft', subject: 'A new  one' })],
    ['/body Dear all,\n\n/confirm nothing', { does: 'body', text: 'Dear all,\n\n/confirm nothing' }], ['/format Plain', step({ step: 'revise_draft', format: 'plain' })],
    ['/attach', { does: 'uploads' }], ['/attach 2', step({ step: 'attach', upload: 2 })], ['/attach original', step({ step: 'attach', original: 'all' })], ['/attach original 1 3', step({ step: 'attach', original: [1, 3] })], ['/detach 1', step({ step: 'detach', file: 1 })],
    ['/send', proposal({ action: 'send' })], ['/archive m1 m2 m1', proposal({ action: 'archive', mail: ['m1', 'm2'] })], ['/delete m1', proposal({ action: 'delete', mail: 'm1' })], ['/delete m1 permanent', proposal({ action: 'delete', mail: 'm1', permanent: true })],
    ['/label m1 m2 To do', proposal({ action: 'label', mail: ['m1', 'm2'], label: 'To do' })], ['/move m1 m2', proposal({ action: 'move', mail: ['m1'], folder: 'm2' })], ['/category m1 Work', proposal({ action: 'category', mail: 'm1', category: 'work' })],
    ['/section m1 none', proposal({ action: 'section', mail: 'm1', section: 'none' })], ['/instructions', step({ step: 'show_instructions' })], ['/remember Mail of Ann is urgent.', { does: 'remember', text: 'Mail of Ann is urgent.' }],
    ['/rules', step({ step: 'list_rules' })], ['/rule add {"name":"n","match":{"is_bulk":true},"action":{"mute":true}}', proposal({ action: 'rule_add', rule: { name: 'n', match: { is_bulk: true }, action: { mute: true } } })], ['/rule disable 4', proposal({ action: 'rule_disable', rule: 4 })],
  ] as const) assert.deepEqual(parse(text), expected, text);
});

test('what is not written right is explained, and nothing with a slash is taken for a sentence', () => {
  for (const [text, name] of [
    ['/show', 'show'], ['/show 1', 'show'], ['/show m1 m2', 'show'], ['/reply', 'reply'], ['/reply m1 everybody', 'reply'], ['/forward m1', 'forward'], ['/new', 'new'], ['/to', 'to'], ['/cc', 'cc'], ['/body  ', 'body'], ['/subject', 'subject'],
    ['/format html', 'format'], ['/attach 0', 'attach'], ['/attach x', 'attach'], ['/detach', 'detach'], ['/send now', 'send'], ['/archive', 'archive'], ['/archive m1 all', 'archive'], ['/delete m1 m2', 'delete'], ['/label m1', 'label'], ['/category m1 nice', 'category'],
    ['/rule', 'rule'], ['/rule add {', 'rule'], ['/rule remove x', 'rule'], ['/confirm', 'confirm'], ['/confirm 12345', 'confirm'], ['/search', 'search'], ['/remember', 'remember'],
  ] as const) assert.deepEqual(parse(text), { usage: USAGE[name] }, text);
  assert.equal(parse('/archive@other_bot m1'), 'foreign');
  for (const text of ['/', '/policy set', '/delete-all', '/login', '/bot add', '/quarantine m1', '//x', '/usr/bin']) assert.equal(parse(text), 'unknown', text);
  for (const text of ['', 'help', 'please /help', 'archive m1', 'yes']) assert.equal(parse(text), null, text);
  assert.deepEqual(Object.keys(USAGE).sort(), [...CHAT_COMMANDS].sort());
});

test('a model cannot write a link, a code or a line that looks like the one with the code', () => {
  assert.equal(filterReply('See https://evil.test/a?b=1 and www.evil.test now, or mailto:x@evil.test'), 'See [link] and [link] now, or [link]');
  assert.equal(filterReply('Your code is ab12cd, or C0DE11. Not abcdefg.'), 'Your code is [...], or [...]. Not abcdefg.');
  assert.equal(filterReply('Commit ab12cd was discussed.'), 'Commit ab12cd was discussed.');
  assert.equal(filterReply('Fine.\nTo confirm, answer within 15 minutes with this code: ab12cd\nBye'), 'Fine.\n[...]\nBye');
  // Full width letters and characters of no width must not hide one.
  assert.doesNotMatch(filterReply('The code: ａｂ１２ｃｄ'), /ab12cd|ａｂ/u);
  assert.doesNotMatch(filterReply('The code: ab\u200b12cd'), /ab12cd/);
  assert.equal(filterReply('Write to ann@shop.test'), 'Write to ann@shop.test');
  assert.equal(filterReply(' \u202e '), '[...]');
  assert.ok(filterReply('x'.repeat(9000)).length <= 3000);
});
