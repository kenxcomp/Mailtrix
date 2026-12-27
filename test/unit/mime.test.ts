import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { htmlDocument } from '../../src/compose/html.ts';
import type { AttachedFile } from '../../src/domain/contracts/write-schemas.ts';
import { buildMime } from '../../src/mime/build.ts';

const base = { from: 'me@corp.test', text: 'Hi\nthere', message_id: '<1@corp.test>', date: Date.UTC(2026, 5, 15), in_reply_to: null, references: [] };
const to = [{ address: 'bob@x.test', field: 'to' as const, origin: 'user' as const }];
const file = (filename: string, text: string, mime_type = 'application/pdf') => ({
  bytes: Buffer.from(text), file: { filename, mime_type, size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), origin: 'file', source_position: null } satisfies AttachedFile,
});
const structure = (source: Uint8Array) => [...Buffer.from(source).toString('latin1').matchAll(/^Content-Type: ([^;\r]+)/gm)].map(([, type]) => type);

test('only the levels that a message needs, in the order plain, HTML, files', async () => {
  const html = htmlDocument('<p>Hi</p>');
  const files = [file('a.pdf', 'one'), file('b.html', '<p>x', 'text/html')];
  assert.deepEqual(structure(await buildMime(base, 's', to)), ['text/plain']);
  assert.deepEqual(structure(await buildMime({ ...base, html }, 's', to)), ['multipart/alternative', 'text/plain', 'text/html']);
  assert.deepEqual(structure(await buildMime(base, 's', to, files)), ['multipart/mixed', 'text/plain', 'application/pdf', 'text/html']);
  assert.deepEqual(structure(await buildMime({ ...base, html }, 's', to, files)), ['multipart/mixed', 'multipart/alternative', 'text/plain', 'text/html', 'application/pdf', 'text/html']);
  assert.deepEqual(await buildMime({ ...base, html: null, body_format: 'plain', attachments: [] } as typeof base, 's', to), await buildMime(base, 's', to));
});

test('every part comes back as it was, and the bytes are the same each time', async () => {
  const html = htmlDocument('<p>Grüße <a href="https://x.test/">世界</a></p>');
  const names = ['a.pdf', 'Übersicht "1"; x=y.pdf', '世界 '.repeat(40) + '.pdf', "it's (2) 100%.txt", '=?utf-8?Q?a?=.txt', '-x.txt'];
  const files = [...names.map((name, i) => file(name, `content ${i}\r\n.\n`)), file('empty.bin', '')];
  const bytes = await buildMime({ ...base, html }, 's', to, files);
  assert.deepEqual(await buildMime({ ...base, html }, 's', to, files), bytes);
  assert.notDeepEqual(await buildMime({ ...base, html, message_id: '<2@corp.test>' }, 's', to, files), bytes);
  assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /[^\r]\n|[\x80-\xff]|^Content-Transfer-Encoding: (?!base64)/m);
  const parsed = await simpleParser(Buffer.from(bytes), { skipImageLinks: true });
  assert.deepEqual([parsed.text, parsed.html], [base.text, html]);
  assert.deepEqual(parsed.attachments.map(({ filename, contentType, contentDisposition, content }) => [filename, contentType, contentDisposition, createHash('sha256').update(content).digest('hex')]),
    files.map(({ file: { filename, mime_type, sha256 } }) => [filename, mime_type, 'attachment', sha256]));
});
