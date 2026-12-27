import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withOriginals } from '../../src/app/attachment-files.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { tempDir } from '../support/system.ts';
import { imapHome } from './support.ts';

async function draftHome(t: TestContext) {
  const f = await imapHome(t);
  const dir = tempDir(t);
  const file = (name: string, text = name) => { const path = join(dir, name); writeFileSync(path, text); return path; };
  const draft = await f.services.drafts.create({ accountId: 'a', kind: 'new', to: ['bob@x.test'], subject: 'Hi', body: 'hello' });
  const names = () => f.services.drafts.get(draft.id).attachments.map(({ filename }) => filename);
  const stored = () => { try { return readdirSync(join(f.home, 'attachments')); } catch { return []; } };
  const revision = () => Number(f.rows('SELECT revision FROM drafts')[0]);
  return { ...f, file, id: draft.id, names, stored, revision };
}

test('files are added at the end and removed by place, and every change is a new revision', async (t) => {
  const f = await draftHome(t);
  const first = await f.services.drafts.attach(f.id, [f.file('a.pdf'), f.file('b.txt')]);
  assert.deepEqual(first.attachments.map(({ filename, mimeType, size, origin }) => [filename, mimeType, size, origin]), [['a.pdf', 'application/pdf', 5, 'file'], ['b.txt', 'text/plain', 5, 'file']]);
  assert.equal(first.attachmentsState, 'ready');
  assert.deepEqual([f.revision(), f.stored().length], [2, 2]);
  await f.services.drafts.attach(f.id, [f.file('a.pdf', 'other bytes')]);
  assert.deepEqual(f.names(), ['a.pdf', 'b.txt', 'a (2).pdf']);
  f.services.drafts.detach(f.id, 1);
  assert.deepEqual([f.names(), f.revision()], [['b.txt', 'a (2).pdf'], 4]);
  for (const place of [0, 3, 1.5, -1]) assert.throws(() => f.services.drafts.detach(f.id, place), { code: 'not_found' });
  assert.equal(f.revision(), 4);
  f.services.drafts.detach(f.id, 1);
  f.services.drafts.detach(f.id, 1);
  assert.deepEqual([f.names(), f.services.drafts.get(f.id).attachmentsState], [[], 'none']);
  const audit = f.rows("SELECT detail_json FROM audit_log WHERE event = 'draft.attached'").map(String);
  assert.equal(audit.length, 5);
  assert.ok(audit.every((row) => !/pdf|txt/.test(row)), 'no name of a file in the audit log');
});

test('one bad file or a limit leaves the draft and the store as they were', async (t) => {
  const f = await draftHome(t);
  await f.services.drafts.attach(f.id, [f.file('a.pdf')]);
  await assert.rejects(f.services.drafts.attach(f.id, []), { code: 'invalid_input' });
  await assert.rejects(f.services.drafts.attach(f.id, [f.file('b.txt'), join(f.home, 'mailtrix.db')]), { code: 'invalid_input' });
  await assert.rejects(f.services.drafts.attach(f.id, Array(LIMITS.attachmentsMax).fill(f.file('b.txt'))), { code: 'invalid_input' });
  await assert.rejects(f.services.drafts.attach(f.id, [f.file('big', 'x'.repeat(LIMITS.attachmentsMaxBytes - 4))]), { code: 'message_too_large' });
  await assert.rejects(f.services.drafts.attach('nope', [f.file('b.txt')]), { code: 'not_found' });
  f.db.prepare("INSERT INTO attachment_files (account_id, sha256, filename, mime_type, size, origin, created_at) VALUES ('a', ?, 'x', 'a/b', ?, 'file', 1)").run('f'.repeat(64), LIMITS.attachmentsMaxBytes);
  for (let n = 1; n < 25; n += 1) f.db.prepare("INSERT INTO attachment_files (account_id, sha256, filename, mime_type, size, origin, created_at) VALUES ('a', ?, 'x', 'a/b', ?, 'file', 1)").run(String(n).padStart(64, '0'), LIMITS.attachmentsMaxBytes);
  await assert.rejects(f.services.drafts.attach(f.id, [f.file('b.txt')]), { code: 'conflict' });
  assert.deepEqual([f.names(), f.revision(), f.stored().length], [['a.pdf'], 2, 1]);
  f.services.drafts.discard(f.id);
  await assert.rejects(f.services.drafts.attach(f.id, [f.file('b.txt')]), { code: 'conflict' });
});

test('files of the original come where the earlier ones were', () => {
  type Item = { n: string; origin: 'file' | 'original' };
  const file = (n: string): Item => ({ n, origin: 'file' });
  const original = (n: string): Item => ({ n, origin: 'original' });
  const names = (files: { n: string }[]) => files.map(({ n }) => n).join('');
  assert.equal(names(withOriginals([file('a'), original('x'), file('b'), original('y')], [original('1'), original('2')])), 'a12b');
  assert.equal(names(withOriginals([file('a'), file('b')], [original('1')])), 'ab1');
  assert.equal(names(withOriginals([original('x'), file('b')], [])), 'b');
});
