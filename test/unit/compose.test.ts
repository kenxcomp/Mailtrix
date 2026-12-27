import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { parseAddress } from '../../src/compose/address.ts';
import { finishedBody } from '../../src/compose/body.ts';
import { subjectFor, threadingFor } from '../../src/compose/headers.ts';
import { answerRecipients, checked, namedRecipients } from '../../src/compose/recipients.ts';
import type { SourceMessage } from '../../src/compose/source.ts';
import { cleanText, cutBytes, givenText } from '../../src/compose/text.ts';
import type { DraftKind } from '../../src/domain/contracts/writes.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { buildMime } from '../../src/mime/build.ts';

const OWN = 'me@corp.test';
const mail = (over: Partial<SourceMessage> = {}): SourceMessage => ({
  id: 1, accountId: 'a', contentKey: 'k', fromName: 'Ann', fromAddress: 'ann@shop.test', replyTo: null, to: [OWN], cc: [], subject: 'Offer',
  sentAt: Date.UTC(2026, 5, 15, 12), receivedAt: 0, bodyText: 'Full text', bodyMain: 'Main', attachments: [], attachmentsCut: false, messageIdHeader: '<m@shop.test>', references: [], providerThread: 't1',
  security: { level: 'none', codes: [], verifiedAuthentication: [] }, ...over,
});

test('an address is a bare one, or none', () => {
  for (const [text, address] of [["O'Neil+x_1@Mail.Corp.TEST", "O'Neil+x_1@mail.corp.test"], ['a@localhost', 'a@localhost'], ['a@xn--mnchen-3ya.test', 'a@xn--mnchen-3ya.test'], [`${'a'.repeat(64)}@b.test`, `${'a'.repeat(64)}@b.test`]]) assert.equal(parseAddress(text!), address);
  const refused = [
    '', 'a', '@b.test', 'a@', 'a@b..test', 'a@-b.test', 'a@b-.test', 'a@.test', 'a@b.test.', '.a@b.test', 'a.@b.test', 'a..b@c.test', 'a@b@c.test', '"a b"@c.test', 'Ann <a@b.test>', '<a@b.test>',
    'a@[127.0.0.1]', 'a(x)@b.test', 'a@b.test\r\nBcc: x@evil.test', 'a@b.test\n', ' a@b.test', 'a@b.test,c@d.test', 'ä@b.test', 'a@bücher.test', 'a\u200b@b.test', `${'a'.repeat(65)}@b.test`, `a@${'b.'.repeat(130)}test`,
  ];
  assert.deepEqual(refused.filter((text) => parseAddress(text) !== null), []);
});

test('an answer goes to the sender, and to another Reply-To only in a domain of its own', () => {
  const to = (over: Partial<SourceMessage>, kind: 'reply' | 'reply_all' = 'reply') => { const { to, cc, skipped } = answerRecipients(kind, mail(over), OWN); return [to, cc, skipped]; };
  assert.deepEqual(to({ replyTo: 'help@support.shop.test' }), [['help@support.shop.test'], [], 0]);
  assert.deepEqual(to({ replyTo: 'ann@evil.test' }), [['ann@shop.test'], [], 0]);
  assert.deepEqual(to({ fromAddress: 'ann@gmail.com', replyTo: 'bob@gmail.com' }), [['ann@gmail.com'], [], 0]);
  assert.deepEqual(to({ replyTo: 'not an address@shop.test' }), [['ann@shop.test'], [], 0]);
  assert.deepEqual(to({ to: ['ME@corp.test', 'bob@x.test', 'Ann@shop.test', 'bad one'], cc: ['bob@X.test', 'eve@x.test', 'undisclosed'] }, 'reply_all'), [['ann@shop.test', 'bob@x.test'], ['eve@x.test'], 2]);
  assert.deepEqual(to({ fromAddress: null, to: ['bob@x.test'] }, 'reply_all'), [['bob@x.test'], [], 1]);
  assert.throws(() => checked(answerRecipients('reply', mail({ fromAddress: '"x y"@z' }), OWN)), { code: 'invalid_input' });
  const many = Array.from({ length: 21 }, (_, i) => `u${i}@x.test`);
  assert.throws(() => namedRecipients(many.slice(0, 20), many.slice(20)), { code: 'invalid_input' });
  assert.equal(namedRecipients([...many.slice(0, 20), 'U1@x.test'], []).to.length, 20);
});

test('subject and thread headers follow the original and hold nothing that is not a header value', () => {
  assert.equal(subjectFor('reply', undefined, mail({ subject: 'RE: x' })), 'RE: x');
  assert.equal(subjectFor('forward', undefined, mail({ subject: 'FW: x' })), 'FW: x');
  assert.equal(subjectFor('reply', 'x\r\nBcc: evil@x.test\u202e', mail()), 'Re: x Bcc: evil@x.test');
  const ids = Array.from({ length: 30 }, (_, i) => `<${i}@x>`);
  const threading = threadingFor('reply', 'Re: offer', mail({ references: [...ids, '<bad id>', '<a@b>\r\nX: y', '<m@shop.test>'] }), 'gmail');
  assert.deepEqual([threading.references.length, threading.references[0], threading.references.at(-1), threading.inReplyTo], [20, '<11@x>', '<m@shop.test>', '<m@shop.test>']);
  assert.equal(threading.thread, null, 'the subject differs in its case');
  assert.equal(threadingFor('reply_all', 'Re: Offer', mail(), 'gmail').thread, 't1');
  assert.equal(threadingFor('reply', 'Re: Offer', mail(), 'outlook').thread, null);
  assert.deepEqual(threadingFor('reply', 'Re: Offer', mail({ references: null }), 'imap').references, ['<m@shop.test>']);
  assert.deepEqual(threadingFor('reply', 'Re: Offer', mail({ references: ids, messageIdHeader: null }), 'imap'), { inReplyTo: null, references: [], thread: null });
  assert.deepEqual(threadingFor('forward', 'Fwd: Offer', mail(), 'gmail'), { inReplyTo: null, references: [], thread: null });
});

test('the body names what is missing and stays within its limit', () => {
  const finished = (kind: DraftKind, text: string, includeQuote: boolean, source: SourceMessage) => finishedBody({ kind, text, includeQuote, bodyFormat: 'plain', attachments: [] }, source).text;
  assert.equal(finished('reply', 'Hi', true, mail({ bodyMain: 'a\n\nb' })), 'Hi\n\nOn 2026-06-15 12:00 UTC, Ann <ann@shop.test> wrote:\n> a\n>\n> b');
  assert.equal(finished('reply', 'Hi', false, mail()), 'Hi');
  const long = finished('reply', 'Hi', true, mail({ bodyMain: '€'.repeat(3000) }));
  assert.match(long, /€\n> \[270 more characters of the original are not included\]$/);
  const forward = finished('forward', 'x'.repeat(LIMITS.draftTextMaxBytes), true, mail({
    bodyText: 'é'.repeat(200_000), to: Array.from({ length: 5000 }, (_, i) => `${i}@x.test`), attachments: ['a.pdf', 'evil\nFrom: x.zip'], subject: 'S\nTo: me',
  }));
  assert.ok(Buffer.byteLength(forward) <= LIMITS.draftBodyMaxBytes);
  assert.match(forward, /\nSubject: S To: me\n/);
  assert.match(forward, / and 4950 more\n/);
  assert.match(forward, /\[\d+ more characters of the original are not included\]\n\n\[Attachments that are not included: a\.pdf, evil From: x\.zip\]$/);
  assert.equal(cleanText('a\r\n\n \n\t\n\u200b\n\nb\u202e'), 'a\n\n\nb');
  assert.deepEqual(cutBytes('a😀b', 4), { text: 'a', missing: 2 });
  assert.throws(() => givenText('é'.repeat(LIMITS.draftTextMaxBytes / 2 + 1), LIMITS.draftTextMaxBytes, 'the text'), { code: 'invalid_input' });
});

test('the bytes parse back to the values of the request and are the same every time', async () => {
  const content = {
    from: OWN, text: 'Grüße 世界\n.\n..  \n\n' + 'long '.repeat(400), message_id: '<11111111-1111-1111-1111-111111111111@corp.test>', date: Date.UTC(2026, 5, 15, 12),
    in_reply_to: '<m@shop.test>', references: Array.from({ length: 20 }, (_, i) => `<${'r'.repeat(200)}${i}@x>`),
  };
  const subject = `Ré: 世界 ${'x'.repeat(300)} =?utf-8?Q?a?=`;
  const recipients = [["a!#$%&'*+/=?^_`{|}~-z@x.test", 'to'], ['b@mail.x.test', 'to'], ['c@c', 'cc']].map(([address, field]) => ({ address: address!, field: field as 'to' | 'cc', origin: 'user' as const }));
  const bytes = await buildMime(content, subject, recipients);
  assert.deepEqual(await buildMime(content, subject, recipients), bytes);
  const source = Buffer.from(bytes).toString('latin1');
  assert.doesNotMatch(source, /[^\r]\n|[\x80-\xff]|^(Bcc|X-Mailer):/im);
  assert.match(Buffer.from(await buildMime(content, subject, [{ address: 'b@xn--mnchen-3ya.test', field: 'to', origin: 'user' }])).toString(), /^To: b@xn--mnchen-3ya\.test\r$/m);
  assert.match(source, /^Content-Type: text\/plain; charset=utf-8\r$/m);
  const parsed = await simpleParser(Buffer.from(bytes));
  const addresses = (value: typeof parsed.to) => [value ?? []].flat().flatMap((v) => v.value.map((a) => a.address));
  assert.deepEqual([parsed.subject, parsed.text, parsed.messageId, parsed.date?.getTime(), parsed.inReplyTo, parsed.references], [subject, content.text, content.message_id, content.date, content.in_reply_to, content.references]);
  assert.deepEqual([addresses(parsed.from), addresses(parsed.to), addresses(parsed.cc)], [[OWN], recipients.slice(0, 2).map((r) => r.address), ['c@c']]);
});
