import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanHtml, plainOf } from '../../src/compose/html.ts';
import { renderMarkdown } from '../../src/compose/markdown.ts';

test('each element in HTML and in the plain part', () => {
  for (const [text, html, plain] of [
    ['# A *b*\n\nx  \ny\\\nz', '<h1>A <em>b</em></h1>\n<p>x<br>\ny<br>\nz</p>\n', 'A b\n\nx\ny\nz'],
    ['**a** ~~b~~ `c  <d>`', '<p><strong>a</strong> <s>b</s> <code>c  &lt;d&gt;</code></p>\n', 'a ~~b~~ c <d>'],
    ['- a\n- b\n  - c', '<ul>\n<li>a</li>\n<li>b\n<ul>\n<li>c</li>\n</ul>\n</li>\n</ul>\n', '- a\n- b\n  - c'],
    ['3. a\n4. b', '<ol start="3">\n<li>a</li>\n<li>b</li>\n</ol>\n', '3. a\n4. b'],
    ['> a\n>\n> b\n\n---', '<blockquote>\n<p>a</p>\n<p>b</p>\n</blockquote>\n<hr>\n', '> a\n>\n> b\n\n---'],
    ['```sh\na\n  b\n```', '<pre><code>a\n  b\n</code></pre>\n', 'a\n  b'],
    ['|a|b|\n|:-|-:|\n|1|2|', '<table>\n<thead>\n<tr>\n<th align="left">a</th>\n<th align="right">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left">1</td>\n<td align="right">2</td>\n</tr>\n</tbody>\n</table>\n', 'a | b\n1 | 2'],
    ['[Docs](https://x.test/d "title") <https://x.test/e>', '<p><a href="https://x.test/d">Docs</a> <a href="https://x.test/e">https://x.test/e</a></p>\n', 'Docs (https://x.test/d) https://x.test/e'],
    ['[me](mailto:a@x.test?bcc=b@x.test)', '<p><a href="mailto:a@x.test">me</a></p>\n', 'me (mailto:a@x.test)'],
    ['![pic](https://t.test/p.gif) ![](https://t.test/q.gif)', '<p><a href="https://t.test/p.gif">pic</a> <a href="https://t.test/q.gif">https://t.test/q.gif</a></p>\n', 'pic (https://t.test/p.gif) https://t.test/q.gif'],
    ['[![pic](https://t.test/p.gif)](https://x.test/o)', '<p><a href="https://x.test/o">pic</a></p>\n', 'pic (https://x.test/o)'],
  ] as const) {
    assert.equal(renderMarkdown(text), html);
    assert.equal(plainOf(html), plain);
  }
});

test('hostile Markdown stays text, and nothing gets lost in deep nesting', () => {
  for (const text of ['<script>alert(1)</script>', '<img src=x onerror=y>', '[a](javascript:alert(1))', '[a](java&#115;cript:alert(1))', '![a](data:image/png;base64,AA)', '[a]: javascript:x\n\n[a]', '[a](https://b:c@x.test)', '<javascript:alert(1)>', '&lt;img src=x&gt;', '[a](//x.test)']) {
    const html = renderMarkdown(text);
    assert.doesNotMatch(html.replace(/<\/?p>/g, ''), /<[a-z]/i, text);
    assert.equal(cleanHtml(html), html);
  }
  for (const [text, marks] of [['> '.repeat(3000) + 'end', 1], [Array.from({ length: 200 }, (_, i) => `${'  '.repeat(i)}- a${i}.`).join('\n'), 200], ['*a **b '.repeat(3000), 0], ['!['.repeat(500) + 'x' + '](https://x.test)'.repeat(500), 0], ['['.repeat(20_000), 0]] as const) {
    const html = renderMarkdown(text);
    assert.equal(cleanHtml(html), html);
    if (marks === 1) assert.match(plainOf(html), /end$/);
    if (marks === 200) for (let i = 0; i < 200; i += 1) assert.ok(plainOf(html).includes(`a${i}.`), String(i));
  }
  assert.throws(() => renderMarkdown('&'.repeat(262_000)), { code: 'invalid_input' });
});
