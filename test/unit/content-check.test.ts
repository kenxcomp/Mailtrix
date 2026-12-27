import assert from 'node:assert/strict';
import test from 'node:test';
import { isCleanMessage } from '../../src/approval/content.ts';
import { finishedBody, type BodyDraft } from '../../src/compose/body.ts';
import { htmlDocument, isCleanDocument, plainOf } from '../../src/compose/html.ts';
import { misleadingLinks } from '../../src/compose/links.ts';
import type { SourceMessage } from '../../src/compose/source.ts';
import { cleanText } from '../../src/compose/text.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { AttachedFile, MessageContent } from '../../src/domain/contracts/write-schemas.ts';

const source = (over: Partial<SourceMessage> = {}): SourceMessage => ({
  id: 1, accountId: 'a', contentKey: 'full:k', fromName: 'Ann', fromAddress: 'ann@shop.test', replyTo: null, to: ['me@corp.test'], cc: [], subject: 'Offer <b>', sentAt: Date.UTC(2026, 5, 15, 12), receivedAt: 0,
  bodyText: 'Full\n\n**not bold** <i>x</i>\n  indented', bodyMain: 'Main\n# no heading\n[a](https://evil.test)', attachments: ['a.pdf', 'a.pdf', 'c.pdf'], attachmentsCut: false, messageIdHeader: null, references: [], providerThread: null,
  security: { level: 'none', codes: [], verifiedAuthentication: [] }, ...over,
});
const draft = (over: Partial<BodyDraft> = {}): BodyDraft => ({ kind: 'reply', text: 'Hello **you**', includeQuote: true, bodyFormat: 'markdown', attachments: [], ...over });
const original = (source_position: number): AttachedFile => ({ sha256: 'a'.repeat(64), filename: `x${source_position}`, mime_type: 'a/b', size: 1, origin: 'original', source_position });

test('the quote of a Markdown reply is text in a block of its own', () => {
  const { text, html } = finishedBody(draft(), source());
  assert.equal(html, htmlDocument('<p>Hello <strong>you</strong></p>\n<div>On 2026-06-15 12:00 UTC, Ann &lt;ann@shop.test&gt; wrote:</div><blockquote>Main<br>\n# no heading<br>\n[a](https://evil.test)</blockquote>'));
  assert.equal(text, 'Hello you\n\nOn 2026-06-15 12:00 UTC, Ann <ann@shop.test> wrote:\n> Main\n> # no heading\n> [a](https://evil.test)');
  assert.equal(text.replace('Hello you', 'Hello **you**'), finishedBody(draft({ bodyFormat: 'plain' }), source()).text, 'the same quote as in a plain reply');
  assert.deepEqual(finishedBody(draft({ kind: 'new' }), null), { html: htmlDocument('<p>Hello <strong>you</strong></p>\n'), text: 'Hello you' });
});

test('a forward names only what is left out, by place', () => {
  const tail = (attachments: AttachedFile[], bodyFormat: 'plain' | 'markdown') => /\[Attachments that are not included: (.*)\]$/.exec(finishedBody(draft({ kind: 'forward', attachments, bodyFormat }), source()).text)?.[1];
  for (const format of ['plain', 'markdown'] as const) {
    assert.deepEqual([tail([], format), tail([original(0)], format), tail([original(0), original(1)], format), tail([0, 1, 2].map(original), format)], ['a.pdf, a.pdf, c.pdf', 'a.pdf, c.pdf', 'c.pdf', undefined]);
  }
  const plain = finishedBody(draft({ kind: 'forward', bodyFormat: 'plain', text: '' }), source()).text;
  assert.equal(finishedBody(draft({ kind: 'forward', text: '' }), source()).text, plain);
  assert.match(plain, /\*\*not bold\*\* <i>x<\/i>\n  indented/);
});

test('a forward stays within both limits, whatever its text turns into', () => {
  for (const char of ['&', '€', ' \n', 'x']) {
    const { text, html } = finishedBody(draft({ kind: 'forward' }), source({ bodyText: char.repeat(LIMITS.storedTextMaxBytes / Buffer.byteLength(char)) }));
    assert.ok(Buffer.byteLength(text) <= LIMITS.draftBodyMaxBytes && Buffer.byteLength(html!) <= LIMITS.messageHtmlMaxBytes && isCleanDocument(html!), char);
    assert.equal(cleanText(text), text);
    if (char !== ' \n') assert.match(text, /more characters of the original are not included/);
  }
});

test('Markdown that shows nothing is refused', () => {
  assert.throws(() => finishedBody(draft({ kind: 'new', text: '[a]: https://x.test' }), null), { code: 'invalid_input' });
});

test('a stored message is what Mailtrix writes, or it is altered', () => {
  const { text, html } = finishedBody(draft({ kind: 'new', text: 'Hi [there](https://x.test/)' }), null);
  const clean = {
    from: 'me@corp.test', text, body_format: 'markdown', html, attachments: [], message_id: '<1@corp.test>', date: 0, in_reply_to: null, references: [], thread: null,
    draft_id: 'd', draft_revision: 1, draft_kind: 'new', engine: 'given', author: 'cli', sent_copy: 'server', sent_folder: null, warnings: [],
  } satisfies MessageContent;
  const isClean = (over: Partial<MessageContent> = {}) => isCleanMessage({ ...clean, ...over }, 's', [{ address: 'b@x.test', field: 'to', origin: 'user' }]);
  assert.equal(isClean(), true);
  assert.equal(isClean({ body_format: 'plain', html: null }), true);
  const { body_format, html: _html, attachments, ...phase3 } = clean;
  assert.equal(isCleanMessage(phase3, 's', [{ address: 'b@x.test', field: 'to', origin: 'user' }]), true, 'a request of Phase 3');
  const file: AttachedFile = { ...original(0), origin: 'file', source_position: null };
  assert.equal(isClean({ attachments: [file] }), true);
  const bad: Partial<MessageContent>[] = [
    { text: 'Hi there' }, { html: null }, { body_format: 'plain' }, { html: html!.replace('https://x.test/', 'https://evil.test/') }, { html: html!.replace('<p>', '<p style="color:red">') }, { html: html!.replace('<head>', '<head><script></script>') },
    { html: `${html}<!-- x -->` }, { html: html!.replace('<p>', '<p><img src="https://x.test/p">') }, { attachments: [original(0)] }, { attachments: [file, file] }, { attachments: [{ ...file, filename: 'a/b' }] }, { attachments: [{ ...file, mime_type: 'multipart/mixed' }] },
  ];
  for (const over of bad) assert.equal(isClean(over), false, JSON.stringify(over));
});

test('a link that names another place than its target is misleading', () => {
  const misleading = (markdown: string) => misleadingLinks(finishedBody(draft({ kind: 'new', text: markdown }), null).html!).length > 0;
  for (const text of ['[https://bank.test](https://evil.test/)', '[bank.example/login](https://evil.test/)', '[see www.bank.test now](https://evil.test/)', '[mail.bank.test/a](https://bank.test/)', '[ann@bank.test](https://evil.test/)', '[ann@bank.test](mailto:eve@bank.test)', '[https://bank.test](mailto:a@evil.test)', '[**bank**.test/a](https://evil.test/)']) assert.equal(misleading(text), true, text);
  for (const text of ['[click here](https://evil.test/)', '[https://bank.test/a](https://bank.test/b)', '[www.bank.test/a](https://bank.test/)', '[report.pdf](https://x.test/report.pdf)', '[Ann@Bank.test](mailto:ann@bank.test)', '[ann@bank.test](https://bank.test/contact)', '<https://bank.test/>']) assert.equal(misleading(text), false, text);
  assert.deepEqual(misleadingLinks('<a href="https://evil.test/">https://bank.test</a><a href="https://evil.test/">https://bank.test</a>'), ['https://bank.test (https://evil.test/)']);
  assert.equal(plainOf('<a href="https://evil.test/">https://bank.test</a>'), 'https://bank.test (https://evil.test/)');
});
