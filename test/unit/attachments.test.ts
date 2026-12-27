import assert from 'node:assert/strict';
import test from 'node:test';
import { areCleanAttachments, assertWithinLimits } from '../../src/approval/attachments.ts';
import { attachmentName, distinctNames } from '../../src/compose/attachment-name.ts';
import { sentType, typeOfFile } from '../../src/compose/attachment-type.ts';
import { attachmentWarnings } from '../../src/compose/attachment-warnings.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { AttachedFile } from '../../src/domain/contracts/write-schemas.ts';

const file = (value: Partial<AttachedFile> = {}): AttachedFile => ({ sha256: 'a'.repeat(64), filename: 'a.pdf', mime_type: 'application/pdf', size: 3, origin: 'file', source_position: null, ...value });

test('a name is one line without a path, direction marks or an end that was cut off', () => {
  const names: [string, string][] = [
    ['report.pdf', 'report.pdf'], ['/etc/../a b.txt', 'a b.txt'], ['C:\\x\\y.doc', 'y.doc'], ['a\r\nBcc: x.txt', 'a Bcc: x.txt'], ['invoice\u202efdp.exe', 'invoicefdp.exe'],
    ['', 'attachment'], ['..', 'attachment'], ['dir/', 'attachment'], ['\u200b', 'attachment'], ['a\u200b/\u200bb', 'b'], ['.profile', '.profile'],
  ];
  for (const [given, expected] of names) assert.equal(attachmentName(given), expected, JSON.stringify(given));
  const long = attachmentName(`${'😀'.repeat(300)}.pdf`);
  assert.ok(long.length <= LIMITS.attachmentNameMaxChars && long.endsWith('.pdf') && long.isWellFormed());
  for (const [given] of names) assert.equal(attachmentName(attachmentName(given)), attachmentName(given));
});

test('equal names get a number that no other file has', () => {
  assert.deepEqual(distinctNames(['a.pdf', 'A.pdf', 'a (2).pdf', 'a.pdf']), ['a.pdf', 'A (2).pdf', 'a (2) (2).pdf', 'a (3).pdf']);
  const long = `${'x'.repeat(300)}.pdf`;
  const names = distinctNames([long, long, long]);
  assert.equal(new Set(names).size, 3);
  assert.ok(names.every((name) => name.length <= LIMITS.attachmentNameMaxChars && name.endsWith('.pdf')));
  assert.deepEqual(distinctNames(names), names, 'stored names stay as they are');
});

test('a type comes from the table or from a well-formed declaration', () => {
  assert.deepEqual(['a.PDF', 'a.tar.gz', 'pdf', 'a.constructor', 'a.eml'].map(typeOfFile), ['application/pdf', 'application/gzip', ...Array(3).fill('application/octet-stream')]);
  assert.deepEqual([' Image/PNG ', 'text/plain; charset=x', 'message/rfc822', 'multipart/mixed', 'x', 'a/b\r\nBcc: c', null].map(sentType), ['image/png', ...Array(6).fill('application/octet-stream')]);
});

test('warnings name the files, whatever else the message has', () => {
  const warnings = attachmentWarnings([file(), file({ filename: 'run.exe' }), file({ filename: 'invoice.pdf.scr' }), file({ filename: 'list.xlsm' })]);
  assert.deepEqual(warnings.find(({ code }) => code === 'attachment_dangerous')?.values.includes('run.exe'), true);
  assert.deepEqual(warnings.find(({ code }) => code === 'attachment_macro')?.values, ['list.xlsm']);
  assert.ok(warnings.find(({ code }) => code === 'attachment_disguised')?.values.includes('invoice.pdf.scr'));
  assert.deepEqual(attachmentWarnings([file()]), []);
});

test('the limits of a message and the form of stored files', () => {
  assert.throws(() => assertWithinLimits(Array(26).fill(file())), { code: 'invalid_input' });
  assert.throws(() => assertWithinLimits([file({ size: LIMITS.attachmentsMaxBytes }), file({ size: 1 })]), { code: 'message_too_large' });
  assertWithinLimits([file({ size: LIMITS.attachmentsMaxBytes }), file({ size: 0 })]);
  const original = file({ origin: 'original', source_position: 0 });
  assert.equal(areCleanAttachments([file(), { ...original, filename: 'b.pdf' }], true), true);
  assert.equal(areCleanAttachments([original], false), false, 'only a forward has files of an original');
  for (const bad of [{ filename: '../a' }, { mime_type: 'message/rfc822' }, { source_position: 1 }, { origin: 'original' as const }, { size: LIMITS.attachmentsMaxBytes + 1 }]) assert.equal(areCleanAttachments([file(bad)], true), false, JSON.stringify(bad));
  assert.equal(areCleanAttachments([file(), file()], true), false, 'two equal names');
});
