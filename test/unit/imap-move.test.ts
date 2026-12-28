import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { ImapAccountConfig } from '../../src/domain/types.ts';
import { findFolder } from '../../src/providers/imap/folder-move.ts';
import { createImapMailWriter } from '../../src/providers/imap/mail-writer.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { mail } from '../support/mail.ts';

const cert = selfSignedCert();
const CHANGES = new Set(['UID MOVE', 'UID COPY', 'UID STORE', 'UID EXPUNGE', 'CREATE']);

async function setup(t: TestContext, extensions: ('MOVE' | 'UIDPLUS')[] = ['MOVE', 'UIDPLUS']) {
  const server = await FakeImapServer.start({ security: 'tls', ...cert, extensions });
  t.after(() => server.stop());
  for (const [name, use] of [['Work', undefined], ['Bin', '\\Trash'], ['Spam', '\\Junk'], ['My drafts', '\\Drafts'], ['Out', '\\Sent'], ['Old', '\\Archive'], ['Top', '\\Noselect'], ['Own bin', undefined]] as const) {
    const box = server.mailbox(name);
    if (use) box.specialUse = use;
  }
  const { uid } = server.mailbox('INBOX').append(mail({ subject: 'one' }));
  const account = { host: server.host, port: server.port, tlsMode: 'tls', username: server.user, trustedCertPem: cert.cert } as ImapAccountConfig;
  const timings = { socketIdleTimeoutMs: 1_000 };
  let dispatched = 0;
  const failed = (error: unknown) => (error as MailtrixError).code;
  return {
    server, dispatched: () => dispatched,
    changes: () => server.commands.filter(({ name }) => CHANGES.has(name)).map(({ name }) => name),
    find: (folder: string) => findFolder(account, new Secret(server.password), folder, ['Own bin'], new AbortController().signal, () => {}, timings).catch(failed),
    move: async (destination: string) => {
      const writer = createImapMailWriter({ account, smtp: null, password: async () => new Secret(server.password), signal: new AbortController().signal, timings });
      const target = { provider: 'imap' as const, destination, locations: [{ mailbox: 'INBOX', uid, uidValidity: String(server.mailbox('INBOX').uidValidity) }] };
      try { return await writer.move(target, ['Own bin'], async () => { dispatched += 1; }); } catch (error) { return failed(error); } finally { await writer.close(); }
    },
  };
}

test('a move asks for the folders first, and then uses MOVE or its replacement', async (t) => {
  for (const [extensions, commands] of [[['MOVE'], ['UID MOVE']], [['UIDPLUS'], ['UID COPY', 'UID STORE', 'UID EXPUNGE']]] as const) {
    const f = await setup(t, [...extensions]);
    assert.equal(await f.move('Work'), 'done');
    assert.deepEqual([f.changes(), f.dispatched(), f.server.mailbox('Work').messages.length, f.server.mailbox('INBOX').messages.length], [commands, 1, 1, 0]);
    const names = f.server.commands.map(({ name }) => name);
    assert.ok(names.indexOf('LIST') < names.indexOf(commands[0]) && names.includes('LIST'));
  }
  const without = await setup(t, []);
  assert.deepEqual([await without.move('Work'), without.dispatched()], ['unsupported', 0]);
});

test('a folder that is missing or special gets nothing and is never made', async (t) => {
  const f = await setup(t);
  const cases = { Nowhere: 'mailbox_missing', Top: 'mailbox_missing', Bin: 'invalid_input', Spam: 'invalid_input', 'My drafts': 'invalid_input', Out: 'invalid_input', 'Own bin': 'invalid_input' };
  for (const [folder, code] of Object.entries(cases)) assert.deepEqual([await f.move(folder), await f.find(folder)], [code, code], folder);
  assert.deepEqual([f.changes(), f.dispatched(), f.server.mailbox('INBOX').messages.length], [[], 0, 1]);
  assert.deepEqual([await f.find('Old'), await f.find('Work'), await f.find('inbox')], ['Old', 'Work', 'INBOX']);
});
