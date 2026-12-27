import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { cleanAttachments } from '../../src/app/attachment-cleanup.ts';
import type { AttachedFile } from '../../src/domain/contracts/write-schemas.ts';
import { neededFiles } from '../../src/storage/attachment-cleanup.ts';
import { addFile } from '../../src/storage/attachment-files.ts';
import { keepStaged, stageFile } from '../../src/storage/attachment-store.ts';
import { imapHome } from './support.ts';

const NOW = 1_800_000_000_000;

test('rows go when no draft, open request or waiting operation uses them, and bytes when no account names them', async (t) => {
  const f = await imapHome(t);
  const store = async (text: string, account = 'a'): Promise<AttachedFile> => {
    const staged = await stageFile(f.home, [Buffer.from(text)], 100);
    keepStaged(f.home, [staged]);
    const file: AttachedFile = { sha256: staged.sha256, size: staged.size, filename: `${text}.txt`, mime_type: 'text/plain', origin: 'file', source_position: null };
    addFile(f.db, account, file, 1);
    return file;
  };
  const names = () => f.rows('SELECT filename FROM attachment_files ORDER BY filename');
  const request = (id: string, file: AttachedFile, expires: number) => f.db.prepare(`INSERT INTO approval_requests (id, account_id, action, actor, recipients_json, content_json, payload_sha256, created_at, expires_at)
    VALUES (?, 'a', 'send', 'cli', '[]', ?, ?, 1, ?)`).run(id, JSON.stringify({ attachments: [file] }), 'a'.repeat(64), expires);
  const [open, expired] = [await store('open'), await store('expired')];
  await store('unused');
  request(randomUUID(), open, NOW + 1);
  request(randomUUID(), expired, NOW - 1);
  await cleanAttachments(f.db, f.home, () => NOW);
  assert.deepEqual(names(), ['open.txt']);
  assert.deepEqual(neededFiles(f.db, NOW).map(({ sha256 }) => sha256), [open.sha256]);
  assert.deepEqual(readdirSync(`${f.home}/attachments`), [open.sha256]);
  await cleanAttachments(f.db, f.home, () => NOW + 2);
  assert.deepEqual(names(), []);
});

test('the clean-up stops when the process may no longer write', async (t) => {
  const f = await imapHome(t);
  await assert.rejects(cleanAttachments(f.db, f.home, () => NOW, () => { throw new Error('not the owner'); }), /not the owner/);
});
