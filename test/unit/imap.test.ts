import assert from 'node:assert/strict';
import test from 'node:test';
import { IMAP_COMMAND_ALLOWLIST } from '../../src/domain/contracts/enums.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { EngineTimings, ImapAccountConfig } from '../../src/domain/types.ts';
import { toSafeError, UncodedLoginRefusal } from '../../src/providers/imap/errors.ts';
import { createImapProvider } from '../../src/providers/imap/provider.ts';
import { compressUids, expandUidSet } from '../../src/providers/imap/uid-set.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer, type Fault, type FakeCommand } from '../support/fake-imap.ts';
import { mail } from '../support/mail.ts';

const pair = selfSignedCert();
const DAY = 86_400_000;

async function setup(t: test.TestContext, options: { security?: 'tls' | 'starttls'; hideStarttls?: boolean; timings?: EngineTimings; cert?: string | null; extensions?: ('MOVE' | 'UIDPLUS' | 'SPECIAL-USE' | 'ESEARCH')[] } = {}) {
  const security = options.security ?? 'tls';
  const server = await FakeImapServer.start({ security, ...pair, ...(options.hideStarttls ? { hideStarttls: true } : {}), ...(options.extensions ? { extensions: options.extensions } : {}) });
  t.after(() => server.stop());
  const account = { host: server.host, port: server.port, tlsMode: security, trustedCertPem: options.cert === undefined ? pair.cert : options.cert, username: server.user } as ImapAccountConfig;
  const connect = (signal = new AbortController().signal) => createImapProvider(options.timings).connect(account, new Secret(server.password), signal);
  const only = (name: string, fault: Fault | ((c: FakeCommand) => Fault | undefined)) => { server.fault = (c) => (c.name === name ? (typeof fault === 'function' ? fault(c) : fault) : undefined); };
  return { server, connect, only };
}

test('uid sets are compact and expand strictly', () => {
  assert.equal(compressUids([7, 1, 2, 3, 3, 9, 10]), '1:3,7,9:10');
  assert.equal(compressUids([]), '');
  assert.deepEqual(expandUidSet('1:3,7,10:9', 10), [1, 2, 3, 7, 9, 10]);
  assert.equal(expandUidSet('', 10), null);
  assert.equal(expandUidSet('0:3', 10), null);
  assert.equal(expandUidSet('1:*', 10), null);
  assert.equal(expandUidSet('1:5', 3), null);
  assert.equal(expandUidSet('1:2:3', 10), null);
});

test('a session reads and sends only allowed commands', async (t) => {
  for (const security of ['tls', 'starttls'] as const) {
    const { server, connect } = await setup(t, { security });
    const source = mail({ subject: 'one' });
    server.inbox.append(source, { internalDate: new Date(Date.UTC(2026, 5, 1, 3)), seen: true });
    server.inbox.append(mail());
    server.mailbox('Other Box').append(mail());
    const session = await connect();
    assert.deepEqual(await session.openMailbox('INBOX'), { uidValidity: '1000', uidNext: 3, exists: 2 });
    assert.deepEqual(await session.searchUids({ fromUid: 1 }), [1, 2]);
    assert.deepEqual(await session.searchUids({ fromUid: 3 }), []);
    assert.deepEqual(await session.searchUids({ fromUid: 3, toUid: 2 }), []);
    const meta = await session.fetchMetadata([1, 2, 9]);
    assert.deepEqual(meta.get(1), { uid: 1, size: source.length, receivedAt: new Date(Date.UTC(2026, 5, 1, 3)), seen: true, flagged: false });
    assert.equal(meta.size, 2);
    assert.equal(Buffer.from((await session.fetchSource(1, 100))!).toString(), source.slice(0, 100));
    assert.equal(await session.fetchSource(9, 100), null);
    assert.equal((await session.openMailbox('Other Box')).exists, 1);
    await session.openMailbox('INBOX');
    await assert.rejects(session.openMailbox('Missing'), { code: 'mailbox_missing' });
    assert.equal((await session.openMailbox('INBOX')).exists, 2);
    await session.close();
    const allowed = new Set<string>(IMAP_COMMAND_ALLOWLIST);
    assert.deepEqual(server.commands.filter((c) => !allowed.has(c.name) || /BODY\[/i.test(c.args)).map((c) => c.line), []);
    assert.ok(server.commands.filter((c) => c.name === 'UID FETCH').every((c) => /^\S+ \([\w. ]*(BODY\.PEEK\[\]<0\.100>)?[\w. ]*\)$/.test(c.args)), server.commands.map((c) => c.line).join('\n'));
    assert.equal(server.inbox.messages[1]!.flags.size, 0);
  }
});

test('since covers the whole day in every time zone', async (t) => {
  const { server, connect } = await setup(t);
  const since = new Date(Date.UTC(2026, 5, 10, 1));
  server.inbox.append(mail(), { internalDate: new Date(since.getTime() - 3 * DAY) });
  server.inbox.append(mail(), { internalDate: new Date(since.getTime() - 3_600_000) });
  const session = await connect();
  await session.openMailbox('INBOX');
  assert.deepEqual(await session.searchUids({ fromUid: 1, since }), [2]);
  await session.close();
});

test('a limited search is split until it is complete, or fails', async (t) => {
  const { server, connect, only } = await setup(t);
  for (let i = 0; i < 9; i += 1) server.inbox.append(mail());
  const session = await connect();
  await session.openMailbox('INBOX');
  // Handles at most three messages per search and reports the rest as skipped.
  const span = (args: string) => { const m = /(\d+):(\d+|\*)/.exec(args); return m ? (m[2] === '*' ? 9 : Number(m[2])) - Number(m[1]) + 1 : 1; };
  only('UID SEARCH', (c) => (span(c.args) > 3 ? { kind: 'omit', uids: [1, 2, 3, 4, 5], code: 'MESSAGELIMIT 3 6' } : undefined));
  assert.deepEqual(await session.searchUids({ fromUid: 1 }), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  only('UID SEARCH', (c) => (span(c.args) > 3 ? { kind: 'reply', tagged: 'NO [LIMIT] too many' } : undefined));
  assert.deepEqual(await session.searchUids({ fromUid: 2, toUid: 9 }), [2, 3, 4, 5, 6, 7, 8, 9]);
  only('UID SEARCH', (c) => (c.args.includes('*') && !c.args.includes(':') ? undefined : { kind: 'omit', uids: [1], code: 'MESSAGELIMIT 1 2' }));
  await assert.rejects(session.searchUids({ fromUid: 1 }), { code: 'protocol_error' });
  for (const tagged of ['NO refused', 'BAD what', 'OK done']) {
    only('UID SEARCH', { kind: 'reply', tagged });
    await assert.rejects(session.searchUids({ fromUid: 1 }), { code: 'protocol_error' }, tagged);
  }
  await session.close();
});

test('flags are read in any case', async (t) => {
  const { server, connect } = await setup(t);
  server.inbox.append(mail());
  server.inbox.messages[0]!.flags = new Set(['\\SEEN', '\\flagged']);
  const session = await connect();
  await session.openMailbox('INBOX');
  const { seen, flagged } = (await session.fetchMetadata([1])).get(1)!;
  assert.deepEqual({ seen, flagged }, { seen: true, flagged: true });
  await session.close();
});

test('limit codes are read in any case', async (t) => {
  const { server, connect, only } = await setup(t);
  for (let i = 0; i < 4; i += 1) server.inbox.append(mail());
  const session = await connect();
  await session.openMailbox('INBOX');
  for (const fault of [{ kind: 'omit', uids: [1, 2], code: 'messagelimit 2 3' }, { kind: 'omit', uids: [1, 2], code: 'Limit' }, { kind: 'reply', tagged: 'NO [MessageLimit 2] x' }] as Fault[]) {
    only('UID SEARCH', (c) => (/1:4\b/.test(c.args) ? fault : undefined));
    assert.deepEqual(await session.searchUids({ fromUid: 1, toUid: 4 }), [1, 2, 3, 4], JSON.stringify(fault));
  }
  await session.close();
});

test('missing UIDNEXT is derived, missing UIDVALIDITY is an error', async (t) => {
  const { server, connect, only } = await setup(t);
  server.inbox.append(mail(), { uid: 41 });
  const session = await connect();
  // The faked EXAMINE selects nothing on the server, so the search needs an answer too.
  server.fault = (c) => (c.name === 'EXAMINE' ? { kind: 'reply', untagged: ['1 EXISTS', 'OK [UIDVALIDITY 5] ok'], tagged: 'OK [READ-ONLY] done' }
    : c.name === 'UID SEARCH' ? { kind: 'reply', untagged: ['SEARCH 41'], tagged: 'OK done' } : undefined);
  assert.deepEqual(await session.openMailbox('INBOX'), { uidValidity: '5', uidNext: 42, exists: 1 });
  only('EXAMINE', { kind: 'reply', untagged: ['1 EXISTS'], tagged: 'OK [READ-ONLY] done' });
  await assert.rejects(session.openMailbox('INBOX'), { code: 'protocol_error' });
  await session.close();
});

test('a server that ignores the size limit, drops or hangs is an error', async (t) => {
  const { server, connect, only } = await setup(t, { timings: { socketIdleTimeoutMs: 300 } });
  server.inbox.append(mail({ text: 'x'.repeat(5000) }));
  const run = async (fault: Fault, code: string) => {
    server.fault = () => undefined;
    const session = await connect();
    await session.openMailbox('INBOX');
    only('UID FETCH', fault);
    await assert.rejects(session.fetchSource(1, 100), { code }, fault.kind);
    session.destroy();
  };
  await run({ kind: 'ignore-partial' }, 'protocol_error');
  await run({ kind: 'drop' }, 'network_error');
  await run({ kind: 'cut', bytes: 60 }, 'network_error');
  await run({ kind: 'reply', tagged: 'NO busy' }, 'protocol_error');
  await run({ kind: 'hang' }, 'timeout');
});

test('login and TLS failures are told apart and send no credentials without trust', async (t) => {
  const refusals: [string, string][] = [
    ['NO [AUTHENTICATIONFAILED] x', 'auth_failed'], ['NO [UNAVAILABLE] x', 'auth_temporarily_refused'], ['NO [INUSE] x', 'auth_temporarily_refused'], ['NO nope', 'auth_failed'], ['NO [EXPIRED] x', 'auth_failed'],
    ['NO [authenticationfailed] x', 'auth_failed'], ['NO [Unavailable] x', 'auth_temporarily_refused'],
  ];
  const plain = await setup(t);
  for (const [tagged, code] of refusals) {
    plain.only('LOGIN', { kind: 'reply', tagged });
    const error = await plain.connect().then(() => null, (e: unknown) => e) as { code: string };
    assert.equal(error.code, code, tagged);
    assert.equal(error instanceof UncodedLoginRefusal, tagged === 'NO nope' || tagged === 'NO [EXPIRED] x');
  }
  plain.only('LOGIN', { kind: 'drop' });
  await assert.rejects(plain.connect(), { code: 'network_error' });

  for (const [options, code] of [
    [{ security: 'starttls', hideStarttls: true }, 'starttls_unavailable'], [{ cert: null }, 'tls_untrusted_certificate'], [{ cert: selfSignedCert().cert }, 'tls_untrusted_certificate'],
    [{ security: 'starttls', cert: null }, 'tls_untrusted_certificate'],
  ] as const) {
    const { server, connect } = await setup(t, options);
    await assert.rejects(connect(), { code }, JSON.stringify(options).slice(0, 60));
    assert.equal(server.count('LOGIN') + server.count('AUTHENTICATE'), 0);
  }
  const silent = await setup(t, { timings: { greetingTimeoutMs: 200 } });
  silent.server.silent = true;
  await assert.rejects(silent.connect(), { code: 'timeout' });
  assert.equal(toSafeError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).code, 'network_error');
  // "Try again later" is not an answer about the message that was asked for.
  assert.equal(toSafeError(Object.assign(new Error('x'), { code: 'ETHROTTLE', responseStatus: 'BAD' })).code, 'timeout');
});

test('an abort drops the connection and every pending call', async (t) => {
  const { server, connect, only } = await setup(t);
  server.inbox.append(mail());
  const controller = new AbortController();
  const session = await connect(controller.signal);
  await session.openMailbox('INBOX');
  only('UID SEARCH', { kind: 'hang' });
  const pending = session.searchUids({ fromUid: 1 });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { code: 'network_error' });
  await assert.rejects(session.openMailbox('INBOX'));
  await assert.rejects(connect(AbortSignal.abort()), { code: 'network_error' });
  await session.close();
});

test('ESEARCH handles empty results cleanly and rejects missing or mismatched answers', async (t) => {
  const { server, connect, only } = await setup(t, { extensions: ['ESEARCH'] });
  server.inbox.append(mail(), { uid: 10 });
  server.inbox.append(mail(), { uid: 11 });
  server.inbox.append(mail(), { uid: 15 });
  const session = await connect();
  assert.deepEqual(await session.openMailbox('INBOX'), { uidValidity: '1000', uidNext: 16, exists: 3 });
  assert.deepEqual(await session.searchUids({ fromUid: 1 }), [10, 11, 15]);
  // Apple iCloud returns ESEARCH COUNT 0 with no ALL item when a range matches nothing.
  assert.deepEqual(await session.searchUids({ fromUid: 16 }), []);
  assert.deepEqual(await session.searchUids({ fromUid: 1, toUid: 1 }), []);
  // Still splits limited ranges under ESEARCH.
  const span = (args: string) => { const m = /(\d+):(\d+|\*)/.exec(args); return m ? (m[2] === '*' ? 15 : Number(m[2])) - Number(m[1]) + 1 : 1; };
  only('UID SEARCH', (c) => (span(c.args) > 4 ? { kind: 'reply', tagged: 'NO [LIMIT] too many' } : undefined));
  assert.deepEqual(await session.searchUids({ fromUid: 10, toUid: 15 }), [10, 11, 15]);
  // Silent OK without ESEARCH, missing ALL, mismatched COUNT, or contradictory ALL on COUNT 0 all fail.
  for (const fault of [
    { kind: 'reply', tagged: 'OK done' },
    { kind: 'reply', untagged: ['ESEARCH UID ALL 10:11'], tagged: 'OK done' },
    { kind: 'reply', untagged: ['ESEARCH UID COUNT 2'], tagged: 'OK done' },
    { kind: 'reply', untagged: ['ESEARCH UID ALL 10:11 COUNT 3'], tagged: 'OK done' },
    { kind: 'reply', untagged: ['ESEARCH UID ALL 10 COUNT 0'], tagged: 'OK done' },
    { kind: 'reply', untagged: ['ESEARCH UID ALL 1:* COUNT 3'], tagged: 'OK done' },
  ] as Fault[]) {
    only('UID SEARCH', fault);
    await assert.rejects(session.searchUids({ fromUid: 1 }), { code: 'protocol_error' }, JSON.stringify(fault));
  }
  await session.close();
});
