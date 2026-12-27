import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stageLocalFile } from '../../src/app/local-file.ts';
import { readStored, keepStaged } from '../../src/storage/attachment-store.ts';
import { tempDir } from '../support/system.ts';

const left = (home: string) => existsSync(join(home, 'attachments')) ? readdirSync(join(home, 'attachments')) : [];

test('a link is followed once and keeps the name that the user gave', async (t) => {
  const [home, dir] = [tempDir(t), tempDir(t)];
  writeFileSync(join(dir, 'real.bin'), 'hello');
  symlinkSync(join(dir, 'real.bin'), join(dir, 'shown.pdf'));
  const staged = await stageLocalFile(home, join(dir, 'shown.pdf'), 100);
  assert.deepEqual([staged.name, staged.size], ['shown.pdf', 5]);
  appendFileSync(join(dir, 'real.bin'), ' later');
  keepStaged(home, [staged]);
  assert.equal(Buffer.from(readStored(home, staged)!).toString(), 'hello');
});

test('only a regular file outside the home, and never one that would block', { timeout: 10_000 }, async (t) => {
  const [home, dir] = [tempDir(t), tempDir(t)];
  writeFileSync(join(home, 'mailtrix.db'), 'secret');
  mkdirSync(join(dir, 'folder'));
  execFileSync('/usr/bin/mkfifo', [join(dir, 'pipe')]);
  symlinkSync(join(home, 'mailtrix.db'), join(dir, 'innocent.txt'));
  symlinkSync(home, join(dir, 'home'));
  for (const path of [join(dir, 'missing'), join(dir, 'folder'), join(dir, 'pipe'), '/dev/zero', join(home, 'mailtrix.db'), join(dir, 'innocent.txt'), join(dir, 'home', 'mailtrix.db')]) {
    await assert.rejects(stageLocalFile(home, path, 100), (error: Error & { code?: string }) => error.code === 'invalid_input' && !error.message.includes(path), path);
  }
  writeFileSync(join(dir, 'large'), 'x'.repeat(101));
  await assert.rejects(stageLocalFile(home, join(dir, 'large'), 100), { code: 'message_too_large' });
  assert.deepEqual(left(home), []);
});

test('a file that changes while it is read is refused', async (t) => {
  const [home, dir] = [tempDir(t), tempDir(t)];
  const path = join(dir, 'growing');
  writeFileSync(path, Buffer.alloc(8 * 1024 * 1024));
  const staging = stageLocalFile(home, path, 20 * 1024 * 1024);
  const timer = setInterval(() => truncateSync(path, 1024), 1);
  try { await assert.rejects(staging, { code: 'conflict' }); } finally { clearInterval(timer); }
  assert.deepEqual(left(home), []);
});
