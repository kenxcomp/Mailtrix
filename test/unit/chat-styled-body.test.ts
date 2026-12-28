import assert from 'node:assert/strict';
import test from 'node:test';
import { activeSpans } from '../../src/chat/active.ts';
import { feishuPost } from '../../src/chat/feishu/post.ts';
import { styledBody } from '../../src/chat/styled-body.ts';
import { flatSpans } from '../../src/chat/styles.ts';
import { telegramMessage } from '../../src/chat/telegram/entities.ts';
import { htmlDocument, plainOf } from '../../src/compose/html.ts';
import { renderMarkdown } from '../../src/compose/markdown.ts';

const styled = (markdown: string) => {
  const html = htmlDocument(renderMarkdown(markdown));
  const { text, spans } = styledBody(html);
  assert.equal(text, plainOf(html));
  return spans.map(({ style, start, length }) => `${style}: ${text.slice(start, start + length)}`);
};

test('the styles of a body stand over the text of its plain part', () => {
  assert.deepEqual(styled('Hi **Ann**, *soon* and ~~never~~ `x = 1`'), ['bold: Ann', 'italic: soon', 'strikethrough: ~~never~~', 'code: x = 1']);
  assert.deepEqual(styled('# Plan\n\n> one\n> two'), ['bold: Plan', 'quote: > one two']);
  assert.deepEqual(styled('```\nif (a) {\n\n  b\n}\n```'), ['code: if (a) {', 'code:   b\n}']);
  assert.deepEqual(styled('- **a** and *b*\n- c'), ['bold: a', 'italic: b']);
  // The offsets count UTF-16 units.
  assert.deepEqual(styled('😀😀 **fett** [**Ann**](https://example.test/x)'), ['bold: fett', 'bold: Ann']);
  assert.deepEqual(styledBody('').spans, []);
});

test('what a client would make active gets fixed width, and nothing else does', () => {
  const active = (text: string) => activeSpans(text).map(({ start, length }) => text.slice(start, start + length));
  assert.deepEqual(active('See https://example.test/a?b, www.evil.example or tg://resolve and mail bob@corp.test'), ['https://example.test/a?b,', 'www.evil.example', 'tg://resolve', 'bob@corp.test']);
  assert.deepEqual(active('ask @bob about #tag, $CASH and /start (/help) now'), ['@bob', '#tag,', '$CASH', '/start', '(/help)']);
  assert.deepEqual(active('call +49 (30) 123-456 or 20261227'), ['+49 (30) 123-456', '20261227']);
  assert.deepEqual(active('We meet at 10:30, e.g. and/or later. Bring 5 of them; 100 %'), []);
});

test('no run of a style meets one in fixed width', () => {
  assert.deepEqual(flatSpans('abcdef', [{ style: 'bold', start: 0, length: 6 }, { style: 'code', start: 2, length: 2 }, { style: 'code', start: 3, length: 1 }]),
    [{ style: 'bold', start: 0, length: 2 }, { style: 'code', start: 2, length: 2 }, { style: 'bold', start: 4, length: 2 }]);
});

test('each service gets text and styles apart', () => {
  const message = [{ kind: 'code' as const, text: 'a <b>\n*c*' }, { kind: 'text' as const, text: '😀 bold\nat @bob', spans: [{ style: 'bold' as const, start: 3, length: 4 }, { style: 'code' as const, start: 11, length: 4 }] }];
  assert.deepEqual(telegramMessage(message), { text: 'a <b>\n*c*\n😀 bold\nat @bob', entities: [{ type: 'pre', offset: 0, length: 9 }, { type: 'bold', offset: 13, length: 4 }, { type: 'code', offset: 21, length: 4 }] });
  assert.deepEqual(JSON.parse(feishuPost(message)), { en_us: { title: '', content: [
    [{ tag: 'code_block', language: 'TEXT', text: 'a <b>\n*c*' }],
    [{ tag: 'text', text: '😀 ' }, { tag: 'text', text: 'bold', style: ['bold'] }],
    // A post has no fixed width inside of a line.
    [{ tag: 'code_block', language: 'TEXT', text: 'at @bob' }],
  ] } });
});
