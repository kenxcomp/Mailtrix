import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { NewDraft } from '../../src/app/write-services.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { Fault } from '../support/fake-imap.ts';
import { mail, type MailOptions } from '../support/mail.ts';
import { gmailHome, graphHome, imapHome } from './support.ts';

const files: MailOptions = { subject: 'Files', messageId: '<files@x.test>', attachments: [{ name: 'a.txt', type: 'text/plain', content: 'first' }, { name: 'b.eml', type: 'message/rfc822', content: 'x' }, { name: 'a.txt', type: 'text/plain', content: 'third' }] };
/** Above what sync reads, so the stored list ends with the second one. */
const cut: MailOptions = { ...files, attachments: [{ name: 'a.txt', content: 'first' }, { name: 'big.bin', content: Buffer.alloc(LIMITS.sourceMaxBytes, 1) }, { name: 'late.txt', content: 'late' }] };
const forward = { accountId: 'a', kind: 'forward', messageId: '1', to: ['bob@x.test'] } satisfies NewDraft;
const code = (work: Promise<unknown>) => work.then(() => 'done', (error: { code: string }) => error.code);

const stored = (home: string) => { try { return readdirSync(join(home, 'attachments')); } catch { return []; } };
async function imap(t: TestContext, options: MailOptions = files) {
  const f = await imapHome(t);
  const message = f.receive(options);
  await (await f.engine()).runOnce({ force: true });
  const create = (more: Partial<NewDraft> = { attachOriginal: 'all' }) => f.services.drafts.create({ ...forward, ...more });
  return { ...f, message, create };
}

test('each kind of provider gives the original again, by place or all of it', async (t) => {
  for (const start of [imapHome, gmailHome, graphHome]) {
    const f = await start(t);
    if ('server' in f) f.receive(files); else ('gmail' in f ? f.gmail : f.graph).deliver(mail(files));
    await (await f.engine()).runOnce({ force: true });
    const all = await f.services.drafts.create({ ...forward, attachOriginal: 'all' });
    assert.deepEqual(all.attachments.map(({ filename, mimeType, size, origin }) => [filename, mimeType, size, origin]), [
      ['a.txt', 'text/plain', 5, 'original'], ['b.eml', 'application/octet-stream', 1, 'original'], ['a (2).txt', 'text/plain', 5, 'original'],
    ]);
    assert.equal(all.attachmentsState, 'ready');
    const one = await f.services.drafts.create({ ...forward, attachOriginal: [3] });
    assert.deepEqual([one.attachments.map(({ filename, sha256 }) => [filename, sha256]), f.rows(`SELECT source_position FROM draft_attachments WHERE draft_id = '${one.id}'`)], [[['a.txt', all.attachments[2]!.sha256]], ['2']]);
    assert.ok(!stored(f.home).some((name) => name.startsWith('.')));
  }
});

test('a mail that was cut is read to its end, and only then has all of its attachments', async (t) => {
  const f = await imap(t, cut);
  assert.equal(Number(f.rows('SELECT count(*) FROM attachments')[0]), 2);
  assert.match(f.rows('SELECT content_key FROM messages')[0]!, /^cut:/);
  const all = await f.create();
  assert.deepEqual(all.attachments.map(({ filename }) => filename), ['a.txt', 'big.bin', 'late.txt']);
  assert.deepEqual((await f.create({ attachOriginal: [3] })).attachments.map(({ filename, size }) => [filename, size]), [['late.txt', 4]]);
  assert.equal(await code(f.create({ attachOriginal: [4] })), 'attachment_unavailable');

  const { source, internalDate } = f.message;
  const drafts = f.services.drafts.list().length;
  const changes: [string, () => void][] = [
    ['first part', () => { f.message.source = Buffer.from(source); f.message.source[source.indexOf('Subject')] = 0x73; }],
    ['size', () => { f.message.source = Buffer.concat([source, Buffer.from('\r\n')]); }],
    ['time', () => { f.message.internalDate = new Date(internalDate.getTime() + 1_000); }],
  ];
  for (const [name, change] of changes) {
    change();
    assert.equal(await code(f.create()), 'conflict', name);
    f.message.source = source; f.message.internalDate = internalDate;
  }
  // The server gives less than it announces.
  f.server.fault = ({ name, args }): Fault | undefined => (name === 'UID FETCH' && args.includes(`<${LIMITS.originalPieceBytes}`) ? { kind: 'omit', uids: [1] } : undefined);
  assert.equal(await code(f.create()), 'conflict');
  f.server.fault = ({ name, args }) => (name === 'UID FETCH' && args.includes(`<${LIMITS.originalPieceBytes}`) ? { kind: 'cut', bytes: 1_000 } : undefined);
  assert.equal(await code(f.create()), 'network_error');
  assert.equal(f.services.drafts.list().length, drafts);
  assert.ok(!stored(f.home).some((name) => name.startsWith('.')), 'nothing is left of the ones that failed');
});

test('a mail that is elsewhere, or not the same one any more, is a conflict', async (t) => {
  const f = await imap(t);
  const { source } = f.message;
  f.message.source = Buffer.from(source.toString().replace('Files', 'Filez'));
  assert.equal(await code(f.create()), 'conflict');
  f.message.source = source;
  f.server.inbox.uidValidity += 1;
  assert.equal(await code(f.create()), 'conflict');
  f.server.inbox.uidValidity -= 1;
  assert.equal(await code(f.create()), 'done');
  f.server.inbox.remove(f.message.uid);
  assert.equal(await code(f.create()), 'conflict');
  const g = await gmailHome(t);
  const message = g.gmail.deliver(mail(files));
  await (await g.engine()).runOnce({ force: true });
  g.gmail.messages.delete(message.id);
  assert.equal(await code(g.services.drafts.create({ ...forward, attachOriginal: 'all' })), 'conflict');
});

test('attach-original replaces what came from the original and keeps the files of the user', async (t) => {
  const f = await imap(t);
  const draft = await f.create({});
  assert.deepEqual([draft.attachments, draft.attachmentsState], [[], 'none']);
  const names = async (selection?: 'all' | number[]) => (await f.services.drafts.attachOriginal(draft.id, selection)).attachments.map(({ filename }) => filename);
  assert.deepEqual(await names([2]), ['b.eml']);
  assert.deepEqual(await names(), ['b.eml'], 'the last choice counts again');
  assert.deepEqual(await names('all'), ['a.txt', 'b.eml', 'a (2).txt']);
  assert.equal(await code(f.services.drafts.attachOriginal(draft.id, [4])), 'invalid_input');
  const other = await f.services.drafts.create({ accountId: 'a', kind: 'new', to: ['b@x.test'], subject: 'x', body: 'x' });
  assert.equal(await code(f.services.drafts.attachOriginal(other.id, 'all')), 'invalid_input');
  assert.equal(await code(f.services.drafts.attachOriginal('nope', 'all')), 'not_found');
});
