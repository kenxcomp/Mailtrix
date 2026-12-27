import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { MailtrixError } from '../../src/domain/errors.ts';
import type { MailWriter, MessageDispatch, OutgoingMessage } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { ImapAccountConfig } from '../../src/domain/types.ts';
import { createImapMailWriter } from '../../src/providers/imap/mail-writer.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer, type Fault } from '../support/fake-imap.ts';
import { messageDispatch } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';

const cert = selfSignedCert();
const CHANGES = new Set(['UID MOVE', 'UID COPY', 'UID STORE', 'UID EXPUNGE', 'EXPUNGE', 'CLOSE', 'APPEND']);

async function mailbox(t: TestContext, extensions: string[] = ['MOVE', 'UIDPLUS']) {
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  server.extensions.clear();
  for (const name of extensions) server.extensions.add(name);
  for (const name of ['INBOX', 'Junk', 'Work']) server.mailbox(name);
  const message = server.mailbox('INBOX').append(mail({ subject: 'one' }));
  const account = { host: server.host, port: server.port, tlsMode: 'tls', username: server.user, trustedCertPem: cert.cert } as ImapAccountConfig;
  let dispatched = 0;
  const at = (mailbox = 'INBOX', uid = message.uid, uidValidity = String(server.mailbox(mailbox).uidValidity)) => ({ mailbox, uid, uidValidity });
  const run = async <T>(use: (writer: MailWriter, dispatch: MessageDispatch) => Promise<T>, onDispatch: () => void = () => {}): Promise<T | string> => {
    dispatched = 0;
    server.commands.length = 0;
    const writer = createImapMailWriter({ account, smtp: null, password: async () => new Secret(server.password), signal: new AbortController().signal, timings: { socketIdleTimeoutMs: 1_000 } });
    try {
      return await use(writer, messageDispatch(async () => { onDispatch(); dispatched += 1; }));
    } catch (error) { return `${(error as Error).name === 'PartialChange' ? 'partial' : (error as MailtrixError).code}`; } finally { await writer.close(); }
  };
  return {
    server, message, at, run,
    move: (locations = [at()], destination: string | null = 'Junk', onDispatch?: () => void) => run((w, d) => w.quarantine({ provider: 'imap', locations, destination }, d), onDispatch),
    erase: () => run((w, d) => w.erase({ provider: 'imap', locations: [at()], destination: null }, d)),
    label: (label: string) => run((w, d) => w.applyLabel({ provider: 'imap', locations: [at()], destination: null }, label, d)),
    changes: () => server.commands.filter(({ name }) => CHANGES.has(name)).map(({ name }) => name),
    dispatched: () => dispatched,
    uids: (name: string) => server.mailbox(name).messages.length,
  };
}

test('moving uses MOVE, else a copy that UIDPLUS takes out of the old folder, and leaves other marked mail alone', async (t) => {
  for (const [extensions, commands] of [[['MOVE'], ['UID MOVE']], [['UIDPLUS'], ['UID COPY', 'UID STORE', 'UID EXPUNGE']]] as const) {
    const f = await mailbox(t, [...extensions]);
    f.server.mailbox('INBOX').append(mail({ subject: 'other' })).flags.add('\\Deleted');
    assert.equal(await f.move(), 'done');
    assert.deepEqual([f.changes(), f.dispatched(), f.uids('INBOX'), f.uids('Junk')], [commands, 1, 1, 1]);
  }
  const f = await mailbox(t, []);
  assert.deepEqual([await f.move(), await f.erase(), f.dispatched()], ['unsupported', 'unsupported', 0]);
});

test('only the tagged answer to the first change makes a refusal certain', async (t) => {
  const f = await mailbox(t);
  const answers: [Fault, string][] = [
    [{ kind: 'reply', tagged: 'NO not now' }, 'protocol_error'],
    [{ kind: 'reply', tagged: 'BAD what' }, 'protocol_error'],
    [{ kind: 'reply', tagged: 'NO [TRYCREATE] no such folder' }, 'mailbox_missing'],
    [{ kind: 'reply', tagged: 'NO Some of the requested messages no longer exist' }, 'protocol_error'],
    [{ kind: 'reply', untagged: ['OK [COPYUID 1 1 7] moved'], tagged: 'NO but then' }, 'outcome_unknown'],
    [{ kind: 'reply', untagged: ['1 EXPUNGE'], tagged: 'NO but then' }, 'outcome_unknown'],
    [{ kind: 'broken', effect: false, untagged: ['NO nothing happened'], then: 'close' }, 'outcome_unknown'],
    [{ kind: 'drop' }, 'outcome_unknown'],
    [{ kind: 'hang' }, 'outcome_unknown'],
  ];
  for (const [fault, expected] of answers) {
    f.server.fault = ({ name }) => (name === 'UID MOVE' ? fault : undefined);
    assert.equal(await f.move(), expected, JSON.stringify(fault));
    assert.deepEqual(f.changes(), ['UID MOVE'], 'never a second attempt');
  }
});

test('a failure after the copy is unclear, whatever the server says', async (t) => {
  for (const step of ['UID STORE', 'UID EXPUNGE']) {
    const f = await mailbox(t, ['UIDPLUS']);
    f.server.fault = ({ name }) => (name === step ? { kind: 'reply', tagged: 'NO no' } : undefined);
    assert.equal(await f.move(), 'outcome_unknown');
    assert.equal(f.changes().filter((name) => name === 'UID COPY').length, 1);
  }
});

test('erasing takes its mark back when the server refuses, and only then the refusal is certain', async (t) => {
  const f = await mailbox(t);
  f.server.fault = ({ name }) => (name === 'UID EXPUNGE' ? { kind: 'reply', tagged: 'NO no' } : undefined);
  assert.equal(await f.erase(), 'protocol_error');
  assert.equal(f.message.flags.has('\\Deleted'), false);
  f.server.fault = ({ name, args }) => (name === 'UID EXPUNGE' || args.includes('-FLAGS') ? { kind: 'reply', tagged: 'NO no' } : undefined);
  assert.equal(await f.erase(), 'outcome_unknown');
  f.server.fault = () => undefined;
  assert.deepEqual([await f.erase(), f.uids('INBOX')], ['done', 0]);
});

test('each place is dispatched on its own, and a change of only some of them is partial', async (t) => {
  const f = await mailbox(t);
  const copy = f.server.mailbox('Work').append(mail({ subject: 'one' }));
  const [inbox, work] = [f.at(), f.at('Work', copy.uid)];
  assert.deepEqual([await f.move([{ ...inbox, uidValidity: '1' }]), await f.move([{ ...inbox, uid: 99 }]), await f.move([{ ...inbox, mailbox: 'Gone' }]), f.changes()], ['gone', 'gone', 'gone', []]);
  assert.deepEqual([await f.move([]), await f.move([inbox], 'inbox'), await f.move([inbox], null), await f.move([inbox], 'Missing')], ['already_done', 'already_done', 'mailbox_missing', 'mailbox_missing']);
  let calls = 0;
  assert.equal(await f.move([inbox, work], 'Junk', () => { if ((calls += 1) === 2) throw new Error('withdrawn'); }), 'partial');
  assert.deepEqual([f.uids('Junk'), f.uids('Work')], [1, 1]);
  assert.equal(await f.move([work, inbox], 'Junk'), 'partial', 'one is done and the other is gone');
});

test('a label is a keyword that the mailbox permits', async (t) => {
  const f = await mailbox(t);
  assert.deepEqual([await f.label('Later'), [...f.message.flags], await f.label('later')], ['done', ['Later'], 'already_done']);
  f.server.mailbox('INBOX').keywords = false;
  assert.deepEqual([await f.label('Other'), f.dispatched(), await f.label('\\Deleted')], ['unsupported', 0, 'invalid_input']);
});

test('a draft is appended once with its flag, and the name of a folder may need encoding', async (t) => {
  const f = await mailbox(t);
  const bytes = Buffer.from(mail({ subject: 'draft' }));
  const save = (folder: string | null) => f.run((w, d) => w.saveDraft({ mime: bytes, parts: { mime: bytes, to: ['b@x.test'], cc: [], files: [] }, subject: 'draft', from: 'a@b.test', recipients: [], thread: null, folder, sentCopy: 'provider' }, d));
  f.server.mailbox('Entw&APw-rfe');
  assert.equal(await save('Entwürfe'), undefined);
  const [stored] = f.server.mailbox('Entw&APw-rfe').messages;
  assert.deepEqual([stored!.source.equals(bytes), [...stored!.flags]], [true, ['\\Draft']]);
  assert.deepEqual([await save('Nowhere'), await save(null)], ['mailbox_missing', 'mailbox_missing']);
  f.server.fault = ({ name }) => (name === 'APPEND' ? { kind: 'drop' } : undefined);
  assert.equal(await save('Work'), 'outcome_unknown');
});

test('a message is stored only if it is within the limit that the server names', async (t) => {
  const f = await mailbox(t);
  const save = (bytes: number) => f.run((w, d) => w.saveDraft({ folder: 'Work', mime: Buffer.alloc(bytes, 'x') } as unknown as OutgoingMessage, d));
  f.server.appendLimit = 100;
  assert.equal(await save(100), undefined);
  assert.deepEqual([await save(101), f.dispatched(), f.changes()], ['message_too_large', 0, []]);
  f.server.appendLimit = null;
  f.server.fault = ({ name }) => (name === 'APPEND' ? { kind: 'reply', tagged: 'NO [TOOBIG] no' } : undefined);
  assert.equal(await save(101), 'message_too_large');
});
