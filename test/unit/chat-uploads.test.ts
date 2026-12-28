import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ChatFile } from '../../src/chat/transport.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { addFile } from '../../src/storage/attachment-files.ts';
import { setAttachments } from '../../src/storage/draft-attachments.ts';
import { getDraft } from '../../src/storage/drafts.ts';
import { seedBot, seedConversation, sha, talk } from './chat-support.ts';
import { DAY, hubHome } from './hub-support.ts';

function setup(t: TestContext, content: 'full' | 'metadata' = 'full') {
  const f = hubHome(t);
  seedBot(f.db, { content });
  const conversation = seedConversation(f.db);
  f.db.exec("UPDATE accounts SET write_policy = 'gated_send', smtp_host = 'h', smtp_port = 1, smtp_tls_mode = 'tls', smtp_username = 'u', smtp_sent_copy = 'server'");
  const bot = talk(f, { conversation });
  let next = 0;
  const file = (name: string | null, text = `bytes of ${name}`, more: Partial<ChatFile> = {}): ChatFile => {
    next += 1;
    bot.state.files.set(`f${next}`, Buffer.from(text, 'latin1'));
    return { kind: 'document', id: `f${next}`, messageId: 'x', name, size: text.length, ...more };
  };
  const draft = () => getDraft(f.db, String(f.db.prepare('SELECT draft_id FROM chat_conversations').get()!['draft_id']))!;
  return { ...f, ...bot, conversation, file, draft };
}

test('files wait with a number until they are put into a draft', async (t) => {
  const f = setup(t);
  assert.match(await f.send(null, { files: [f.file('plan.pdf')] }), /Received as number 1:\n│ plan\.pdf\n.*application\/pdf, 17 bytes/);
  assert.match(await f.send(null, { files: [f.file('photo.bin', '\x89PNG....', { kind: 'photo', name: null })] }), /│ photo-20\d\d-\d\d-\d\d-\d{6}\.png/);
  assert.match(await f.send('/attach'), /1\. │ plan\.pdf[\s\S]*2\. │ photo-/);
  assert.match(await f.send('/attach 1'), /There is no draft/);
  await f.send('/new x@typed.test');
  await f.send('/body Hello.');
  assert.match(await f.send('/attach 1'), /Attachments: 1\n1\. │ plan\.pdf/);
  assert.match(await f.send('/attach 5'), /No file with this number/);
  // With a draft open and nothing said, a file goes right into it, with its warnings.
  assert.match(await f.send(null, { files: [f.file('report.pdf.exe')] }), /Attached to the draft:\n│ report\.pdf\.exe[\s\S]*attachment_dangerous/);
  assert.deepEqual(f.draft().attachments.map(({ filename, sha256 }) => [filename, sha256]), [['plan.pdf', sha('bytes of plan.pdf')], ['report.pdf.exe', sha('bytes of report.pdf.exe')]]);
  const preview = await f.send('/send');
  assert.match(preview, /plan\.pdf[\s\S]*report\.pdf\.exe[\s\S]*To confirm/);
  await f.send('/detach 2');
  assert.deepEqual(f.rows('SELECT state, reason FROM chat_confirmations'), ['ended changed']);
  assert.deepEqual(f.draft().attachments.map(({ filename }) => filename), ['plan.pdf']);
});

test('a file with a caption waits, and the caption is dealt with', async (t) => {
  const f = setup(t);
  await f.send('/new x@typed.test');
  const answer = await f.send('/body See the file.', { files: [f.file('a.txt')] });
  assert.match(answer, /Received as number 1:[\s\S]*See the file\./);
  assert.deepEqual(f.draft().attachments, []);
  // Both answers of one message have their own id, or a service would drop the second one.
  const ids = f.said.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => id.length <= 50), ids.join());
});

test('a file that the draft cannot take is kept, and the user is told so', async (t) => {
  const f = setup(t);
  await f.send('/new x@typed.test');
  const first = f.draft();
  setAttachments(f.db, 'chat', first, Array.from({ length: LIMITS.attachmentsMax }, (_, n) => { const file = { sha256: sha(`${n}`), filename: `${n}.txt`, mime_type: 'text/plain', size: 1, origin: 'file' as const }; addFile(f.db, 'a', file, f.now()); return { ...file, source_position: null }; }), { settled: true }, f.now());
  const answer = await f.send(null, { files: [f.file('more.txt')] });
  assert.match(answer, /Received as number 1:\n│ more\.txt[\s\S]*could not be put into the draft: .+\.\nPut it into a draft with: \/attach 1/);
  assert.doesNotMatch(answer, /not taken/);
  assert.equal(f.rows('SELECT count(*) FROM chat_files').join(), '1');
});

test('a file that is too large, fails or comes too often is refused by name and leaves nothing', async (t) => {
  const f = setup(t);
  assert.match(await f.send(null, { files: [f.file('big.zip', 'x', { size: LIMITS.telegramFileMaxBytes + 1 })] }), /not taken:\n│ big\.zip[\s\S]*20000000 bytes/);
  assert.match(await f.send(null, { files: [{ kind: 'document', id: 'gone', messageId: 'x', name: 'gone.txt', size: null }] }), /not taken:\n│ gone\.txt/);
  assert.equal(f.rows('SELECT count(*) FROM chat_files').join(), '0');
  const folder = join(f.home, 'attachments');
  assert.deepEqual(existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => String(name).length > 60) : [], []);
  for (let n = 0; n < LIMITS.chatUploadsMax; n += 1) await f.send(null, { files: [f.file(`${n}.txt`)] });
  assert.match(await f.send(null, { files: [f.file('more.txt')] }), /not taken/);
  f.clock.jump(DAY + 1);
  assert.match(await f.send('/attach'), /No file of this chat waits/);
});

test('the name of a file is data: it cannot start a line, a command or a mention', async (t) => {
  const f = setup(t);
  const answer = await f.send(null, { files: [f.file('/confirm\n@all \u202Efdp.exe')] });
  assert.doesNotMatch(answer, /^\/confirm|^@all|\u202E/m);
  assert.ok(f.said.at(-1)!.message.every(({ kind }) => kind === 'code'));
});
