import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { discardTemporary, putInPlace, readInstructionFile, writeTemporary } from '../../src/instructions/file.ts';
import { tempDir } from '../support/system.ts';

test('only a small regular UTF-8 file is read', (t) => {
  const home = tempDir(t);
  const path = join(home, 'MAILTRIX.md');
  const read = (make: () => void) => { rmSync(path, { recursive: true, force: true }); make(); return readInstructionFile(home); };
  assert.deepEqual(read(() => {}), { problem: 'missing' });
  assert.deepEqual(read(() => writeFileSync(path, '\ufeffa\r\nb\rc\u00e4')), { text: 'a\nb\nc\u00e4' });
  assert.deepEqual(read(() => writeFileSync(path, '')), { text: '' });
  assert.deepEqual(read(() => writeFileSync(path, 'x'.repeat(16 * 1024))), { text: 'x'.repeat(16 * 1024) });
  assert.deepEqual(read(() => writeFileSync(path, 'x'.repeat(16 * 1024 + 1))), { problem: 'too_large' });
  assert.deepEqual(read(() => writeFileSync(path, Buffer.from([0x61, 0xff]))), { problem: 'not_utf8' });
  assert.deepEqual(read(() => writeFileSync(path, 'a\0b')), { problem: 'not_utf8' });
  writeFileSync(join(home, 'other'), 'elsewhere');
  assert.deepEqual(read(() => symlinkSync(join(home, 'other'), path)), { problem: 'not_regular' });
  assert.deepEqual(read(() => symlinkSync(join(home, 'nowhere'), path)), { problem: 'not_regular' });
  assert.deepEqual(read(() => mkdirSync(path)), { problem: 'not_regular' });
  assert.deepEqual(read(() => { execFileSync('/usr/bin/mkfifo', [path]); }), { problem: 'not_regular' });
  assert.deepEqual(read(() => { writeFileSync(path, 'x'); chmodSync(path, 0); }), { problem: 'unreadable' });
  assert.deepEqual(read(() => linkSync(join(home, 'other'), path)), { text: 'elsewhere' });
});

test('a text is replaced as a whole, and old remains of a dead process go', (t) => {
  const home = tempDir(t);
  const old = writeTemporary(home, 'dead');
  utimesSync(old, 0, 0);
  const young = writeTemporary(home, 'busy');
  const mine = writeTemporary(home, 'new');
  assert.equal(statSync(mine).mode & 0o777, 0o600);
  putInPlace(home, mine);
  assert.deepEqual(readInstructionFile(home), { text: 'new' });
  assert.deepEqual(readdirSync(home).sort(), [young.slice(home.length + 1), 'MAILTRIX.md'].sort());
  rmSync(join(home, 'MAILTRIX.md'));
  mkdirSync(join(home, 'MAILTRIX.md'));
  assert.throws(() => putInPlace(home, young), { code: 'conflict' });
  discardTemporary(young);
});
