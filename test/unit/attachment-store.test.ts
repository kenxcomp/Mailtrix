import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { discardStaged, isStored, keepStaged, readStored, stageFile, storeSize, sweepStore } from '../../src/storage/attachment-store.ts';
import { tempDir } from '../support/system.ts';

const bytes = (text: string) => [Buffer.from(text)];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test('a file is named by its bytes, for the owner only, and read back only as it was', async (t) => {
  const home = tempDir(t);
  const staged = await stageFile(home, [Buffer.from('he'), Buffer.from('llo')], 5);
  assert.deepEqual([staged.sha256, staged.size, isStored(home, staged), readStored(home, staged)], [digest('hello'), 5, false, null]);
  keepStaged(home, [staged]);
  const path = join(home, 'attachments', staged.sha256);
  assert.deepEqual([statSync(path).mode & 0o777, statSync(join(home, 'attachments')).mode & 0o777], [0o600, 0o700]);
  assert.equal(Buffer.from(readStored(home, staged)!).toString(), 'hello');
  assert.deepEqual([isStored(home, staged), storeSize(home)], [true, 5]);

  writeFileSync(path, 'jello');
  assert.deepEqual([isStored(home, staged), readStored(home, staged)], [true, null], 'the size alone does not prove the bytes');
  keepStaged(home, [await stageFile(home, bytes('hello'), 5)]);
  assert.equal(Buffer.from(readStored(home, staged)!).toString(), 'hello', 'storing it again repairs it');
  assert.equal(readStored(home, { ...staged, size: 4 }), null);
  assert.equal(readStored(home, { sha256: '../config.json', size: 1 }), null);
  unlinkSync(path);
  writeFileSync(join(home, 'elsewhere'), 'hello');
  symlinkSync(join(home, 'elsewhere'), path);
  assert.deepEqual([isStored(home, staged), readStored(home, staged)], [false, null]);
});

test('an empty file is a file, one that is too large or breaks off leaves nothing', async (t) => {
  const home = tempDir(t);
  const empty = await stageFile(home, [], 0);
  keepStaged(home, [empty]);
  assert.equal(readStored(home, empty)?.length, 0);
  await assert.rejects(stageFile(home, bytes('hello'), 4), { code: 'message_too_large' });
  await assert.rejects(stageFile(home, (async function* () { yield Buffer.from('x'); throw new Error('broken'); })(), 9), /broken/);
  assert.deepEqual(readdirSync(join(home, 'attachments')), [empty.sha256]);
  discardStaged([await stageFile(home, bytes('x'), 1)]);
  assert.deepEqual(readdirSync(join(home, 'attachments')), [empty.sha256]);
});

test('the sweep takes what no row names and temporary files that are old, and nothing else', async (t) => {
  const home = tempDir(t);
  sweepStore(home, () => false, 0);
  const [kept, unnamed, fresh, old] = [await stageFile(home, bytes('a'), 1), await stageFile(home, bytes('b'), 1), await stageFile(home, bytes('c'), 1), await stageFile(home, bytes('d'), 1)];
  keepStaged(home, [kept, unnamed]);
  writeFileSync(join(home, 'attachments', 'mine.txt'), 'x');
  const now = 1_800_000_000_000;
  utimesSync(fresh.path, now / 1000, now / 1000);
  utimesSync(old.path, now / 1000, (now - LIMITS.attachmentTempKeepMs - 1000) / 1000);
  sweepStore(home, (sha256) => sha256 === kept.sha256, now);
  assert.deepEqual([kept.sha256, unnamed.sha256].map((name) => existsSync(join(home, 'attachments', name))), [true, false]);
  assert.deepEqual([existsSync(fresh.path), existsSync(old.path), existsSync(join(home, 'attachments', 'mine.txt'))], [true, false, true]);
});
