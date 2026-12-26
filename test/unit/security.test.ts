import assert from 'node:assert/strict';
import test from 'node:test';
import type { SignalCode } from '../../src/domain/contracts/enums.ts';
import { unreadableMessage } from '../../src/content/message.ts';
import type { ParsedMessage } from '../../src/domain/types.ts';
import { untrustedText as u } from '../../src/domain/text.ts';
import { createStaticSecurityAnalyzer } from '../../src/security/analyzer.ts';
import { attachmentSignals } from '../../src/security/attachments.ts';
import { linkSignals } from '../../src/security/links.ts';

const link = (href: string, text = '') => linkSignals({ href, text });
const file = (name: string, type = 'application/octet-stream') => attachmentSignals({ filename: u(name.replace(/[\u202a-\u202e]/g, '')), rawFilename: name, mimeType: u(type), size: 1 });
const analyze = (change: Partial<ParsedMessage>, trusted: string[] = []) =>
  createStaticSecurityAnalyzer().analyze({ ...unreadableMessage(), status: 'ok', unchecked: 'none', ...change }, { trustedAuthservIds: trusted });

test('links that are fine', () => {
  for (const [href, text] of [
    ['https://www.example.com/x', 'example.com'], ['https://a.example.co.uk', 'https://b.example.co.uk/path'], ['mailto:x@y.test', 'help@bank.com'], ['tel:+123', '123'],
    ['https://example.com', 'help@bank.com'], ['https://example.com', 'Read report.md or v1.2.3'], ['https://例え.jp', '例え.jp'], ['https://пример.com', 'пример.com'], ['#top', 'x'], ['', ''], ['page.html', 'page'],
    ['https://example.com', 'Node.js 26 is out'], ['https://example.com', 'Dr.Smith'],
    ['example.com:8080/', 'example.com'], ['example.com:8080', ''], ['localhost:3000/x', ''],
  ] as const) assert.deepEqual(link(href, text), [], `${href} | ${text}`);
});

test('links that are not', () => {
  const cases: [string, string, SignalCode[]][] = [
    ['https://evil.test/x', 'https://bank.com/login', ['link_mismatch']], ['https://evil.com', 'www.bank.com', ['link_mismatch']], ['https://evil.test', 'bank.test', ['link_mismatch']], ['https://evil.com/bank.com', 'Go to bank.com now', ['link_mismatch']],
    ['https://alice.github.io', 'bob.github.io', ['link_mismatch']], ['http://192.0.2.1/x', '', ['link_ip_host']], ['http://3221225985/', '', ['link_ip_host']], ['http://[2001:db8::1]/', '', ['link_ip_host']],
    ['https://bank.com@evil.test/', '', ['link_credentials']], ['javascript:alert(1)', '', ['link_scheme']], ['java\nscript:alert(1)', '', ['link_scheme']], ['data:text/html,x', '', ['link_scheme']], ['file:///etc', '', ['link_scheme']],
    ['javascript:1/alert(1)', '', ['link_scheme']], ['data:1/x', '', ['link_scheme']], ['vbscript:1', '', ['link_scheme']],
    ['https://раypal.com', '', ['link_homograph']], ['https://xn--ypal-43d9g.com', '', ['link_homograph']], ['https://аррӏе.com', '', ['link_homograph']], ['//evil.com', 'bank.com', ['link_mismatch']],
  ];
  for (const [href, text, expected] of cases) assert.deepEqual(link(href, text), expected, `${href} | ${text}`);
});

test('attachments', () => {
  const cases: [string, string | undefined, SignalCode[]][] = [
    ['a.pdf', 'application/pdf', []], ['a.docx', undefined, []], ['a.zip', 'application/zip', []], ['noext', undefined, []], ['photo.jpg', 'image/jpeg', []],
    ['a.exe', undefined, ['attachment_dangerous']], ['invoice.pdf.exe', undefined, ['attachment_dangerous']], ['A.EXE. ', undefined, ['attachment_dangerous']], ['run.command', undefined, ['attachment_dangerous']],
    ['a.exe', 'application/pdf', ['attachment_dangerous', 'attachment_disguised']], ['a.pdf', 'application/x-msdownload', ['attachment_disguised']],
    ['invoice\u202efdp.exe', undefined, ['attachment_dangerous', 'attachment_disguised']], ['a\u202efdp.txt', undefined, ['attachment_disguised']], ['a.docm', undefined, ['attachment_macro']],
  ];
  for (const [name, type, expected] of cases) assert.deepEqual(file(name, type), expected, name);
});

test('authentication: failures count from anywhere, passes only from a trusted id and only for display', () => {
  const pass = { authservId: 'mx.corp.test', results: [{ method: 'spf', result: 'pass' }, { method: 'dkim', result: 'pass' }] };
  const fail = { authservId: 'x', results: [{ method: 'dkim', result: 'fail' }] };
  assert.deepEqual(analyze({ authenticationResults: [pass] }), { level: 'none', codes: ['auth_unverified'], verifiedAuthentication: [], threat: null });
  assert.deepEqual(analyze({ authenticationResults: [pass] }, ['MX.corp.test']).codes, []);
  const both = analyze({ authenticationResults: [pass, fail] }, ['mx.corp.test']);
  assert.deepEqual([both.level, both.codes, both.verifiedAuthentication.length], ['suspicious', ['auth_fail'], 2]);
  const second = { authservId: 'mx.corp.test', results: [{ method: 'spf', result: 'none' }, { method: 'dmarc', result: 'pass' }] };
  assert.deepEqual(analyze({ authenticationResults: [second, pass] }, ['mx.corp.test']).verifiedAuthentication, [{ method: 'spf', result: 'none' }, { method: 'dmarc', result: 'pass' }, { method: 'dkim', result: 'pass' }]);
  assert.deepEqual(analyze({ authenticationResults: [{ authservId: '', results: [{ method: 'spf', result: 'neutral' }, { method: 'arc', result: 'fail' }] }] }).codes, ['auth_unverified']);
});

test('sender signals and the combined level', () => {
  const spoof = { fromName: u('ceo@corp.test'), fromAddress: u('x@evil.test') };
  assert.deepEqual(analyze(spoof), { level: 'suspicious', codes: ['auth_unverified', 'display_name_spoof'], verifiedAuthentication: [], threat: null });
  assert.deepEqual(analyze({ fromName: u('X@evil.test'), fromAddress: u('x@evil.test') }).codes, ['auth_unverified']);
  assert.equal(analyze({ ...spoof, authenticationResults: [{ authservId: '', results: [{ method: 'spf', result: 'fail' }] }] }).level, 'high');
  assert.deepEqual(analyze({ fromAddress: u('a@mail.corp.com'), replyToAddress: u('a@corp.com') }).codes, ['auth_unverified']);
  assert.deepEqual(analyze({ fromAddress: u('a@corp.com'), replyToAddress: u('a@other.com') }).codes, ['auth_unverified', 'reply_to_mismatch']);
  assert.deepEqual(analyze({ hiddenTextRemoved: true, unchecked: 'attachments' }).codes, ['auth_unverified', 'hidden_text', 'attachments_unchecked']);
});
