import assert from 'node:assert/strict';
import test from 'node:test';
import { createContentParser } from '../../src/content/parser.ts';
import { mail } from '../support/mail.ts';

const limits = { files: 25, bytes: 1000 };
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();

test('places are those of the stored list', async (t) => {
  const parser = createContentParser();
  t.after(() => parser.close());
  const source = Buffer.from(mail({ html: '<p>x</p>', attachments: [{ name: 'a.txt', content: 'one', type: 'Text/Plain' }, { name: 'a.txt', content: 'two' }, { name: 'c.bin', content: Buffer.from([0, 255, 13, 10]) }] }));
  const listed = (await parser.parse(source, { complete: true })).attachments;
  const all = await parser.extract(source, 'all', limits);
  assert.deepEqual(all.map(({ position, filename, mimeType, bytes }) => [position, filename, mimeType, bytes.length]), listed.map(({ filename, mimeType, size }, position) => [position, filename, mimeType, size]));
  assert.deepEqual(all.slice(0, 2).map(({ bytes }) => text(bytes)), ['one', 'two']);
  assert.deepEqual([...all[2]!.bytes], [0, 255, 13, 10]);
  assert.deepEqual((await parser.extract(source, [2, 0], limits)).map(({ position }) => position), [0, 2]);
  await assert.rejects(parser.extract(source, [3], limits), { code: 'attachment_unavailable' });
  await assert.rejects(parser.extract(source, 'all', { files: 2, bytes: 1000 }), { code: 'invalid_input' });
  await assert.rejects(parser.extract(source, 'all', { files: 25, bytes: 9 }), { code: 'message_too_large' });
  assert.deepEqual((await parser.extract(source, [0], { files: 1, bytes: 3 })).length, 1);
  assert.deepEqual(await parser.extract(Buffer.from('not a mail'), 'all', limits), []);
  assert.equal((await parser.parse(source, { complete: true })).status, 'ok', 'the worker goes on');
});

test('the largest original is read in time', { timeout: 60_000 }, async (t) => {
  const parser = createContentParser();
  t.after(() => parser.close());
  const content = Buffer.alloc(20 * 1024 * 1024, 'abc');
  const [file] = await parser.extract(Buffer.from(mail({ attachments: [{ name: 'big.bin', content }] })), 'all', { files: 25, bytes: content.length });
  assert.ok(content.equals(file!.bytes));
});
