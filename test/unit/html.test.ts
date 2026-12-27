import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanHtml, documentLinks, htmlDocument, isCleanDocument, plainOf, textAsHtml } from '../../src/compose/html.ts';
import { safeHref } from '../../src/compose/html-allowlist.ts';
import { cleanText } from '../../src/compose/text.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';

test('only complete web and mail addresses are links, in one form', () => {
  for (const [given, expected] of [
    ['https://x.test/a?b=1&c=2#d', 'https://x.test/a?b=1&c=2#d'], ['HTTP://X.test', 'http://x.test/'], ['https://x.test', 'https://x.test'], [' https://x.test/ä ', 'https://x.test/%C3%A4'],
    ['https://bücher.test/', 'https://xn--bcher-kva.test/'], ['mailto:Ann@X.test?subject=a&bcc=evil@x.test', 'mailto:Ann@x.test'], ['mailto:a%40x.test', 'mailto:a@x.test'],
    ['javascript:alert(1)', null], ['JaVa\u200bscript:alert(1)', null], ['data:text/html,x', null], ['//x.test', null], ['/x', null], ['https:x.test', null], ['https:///x.test', null], ['https://', null], ['https://a@x.test', null], ['https://a:b@x.test', null], ['https://@x.test', null],
    ['https://x.test\\@evil.test', null], ['https://x.test/a b', null], ['mailto:', null], ['mailto:a@x.test,b@x.test', null], ['mailto:a%2500@x.test', null], ['mailto:%', null], ['ftp://x.test', null], ['', null], ['file:///etc/passwd', null],
  ] as const) {
    assert.equal(safeHref(given), expected, given);
    if (expected !== null) assert.equal(safeHref(expected), expected);
  }
});

test('hostile HTML keeps its text and nothing that runs, loads or submits', () => {
  for (const [given, expected] of [
    ['<p onclick="x()" style="a" class="b" id="c">a<script>evil()</script><style>x</style>b</p>', '<p>ab</p>'],
    ['<img src="https://t.test/x.gif"><form action="https://x.test"><input value="v">t</form><!-- c --><svg><a href="https://x.test">s</a></svg>', 't'],
    ['<a href="javascript:x">a</a><a href="https://x.test/&quot;><script>" target="_blank">b</a>', 'a<a href="https://x.test/%22%3E%3Cscript%3E">b</a>'],
    ['<ol start="007"><li>a</ol><ol start="1"></ol><ol start="1;x"></ol>', '<ol start="7"><li>a</li></ol><ol></ol><ol></ol>'],
    ['<table><tr><td align="left">1<td align="x">2</table>', '<table><tr><td align="left">1</td><td>2</td></tr></table>'],
    ['<p>a<div>b</div>c</p>', '<p>a</p><div>b</div>c<p></p>'], ['<ul>x<b>y</b></ul>', '<ul><li>xy</li></ul>'], ['a &lt;b&gt; &amp;amp; \u202e\u200b', 'a &lt;b&gt; &amp;amp; '],
  ] as const) assert.equal(cleanHtml(given), expected, given);
  assert.throws(() => cleanHtml('<p><b>'.repeat(5000)), { code: 'invalid_input' });
});

test('writing twice changes nothing, whatever the input', () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const names = 'p br h1 h3 strong em s ul ol li blockquote pre code hr table thead tbody tr th td a div b font script title foo select option button'.split(' ');
  const texts = ['x', ' ', '\n', '&lt;', '&amp;lt;', '&#13;', '\r\n', '&#xD83D;', '\ud83d', '\u200b', '&nbsp;', '<', '"', '-->', '&#0;'];
  for (let round = 0; round < 4000; round += 1) {
    let html = '';
    for (let i = random(30); i >= 0; i -= 1) {
      const name = names[random(names.length)]!;
      html += [`<${name}>`, `</${name}>`, `<${name} href="https://x.test/${random(3)}" start="${random(20)}" align="center">`, texts[random(texts.length)]!][random(4)]!;
    }
    const once = cleanHtml(html);
    assert.equal(cleanHtml(once), once, JSON.stringify(html));
    const plain = plainOf(once);
    assert.equal(cleanText(plain), plain);
    for (const { href } of documentLinks(once)) assert.ok(plain.includes(href), JSON.stringify([html, plain]));
  }
});

test('a stored document has the fixed frame, a clean content and a limit', () => {
  const good = htmlDocument('<p>a</p>');
  assert.equal(isCleanDocument(good), true);
  assert.equal(plainOf(good), 'a');
  for (const bad of ['<p>a</p>', good.replace('<body>', '<body onload="x">'), good.replace('<head>', '<head><base href="https://x.test">'), `${good} `, htmlDocument('<p class="x">a</p>'), htmlDocument('<img src="x">'), htmlDocument('</body>'), htmlDocument('<ol start="01"></ol>'),
    htmlDocument('<a href="https://X.test/">a</a>'), htmlDocument('<td align="left">x</td>'), htmlDocument('x'.repeat(LIMITS.messageHtmlMaxBytes)), htmlDocument('<b>'.repeat(5000))]) assert.equal(isCleanDocument(bad), false, bad.slice(0, 120));
});

test('a text of somebody else stays the same text', () => {
  const text = 'On <b>Friday</b> & [x](https://x.test):\n\n  two  spaces\n\tand a tab\n> quoted';
  const html = `<div>${textAsHtml(text)}</div>`;
  assert.equal(cleanHtml(html), html);
  assert.equal(plainOf(html), text.replace('\t', '    '));
});
