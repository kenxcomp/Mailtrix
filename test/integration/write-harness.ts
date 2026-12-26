import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { createEngine, type EngineDeps } from '../../src/app/engine.ts';
import { createServices, type ServiceDeps } from '../../src/app/services.ts';
import type { ApprovalPreview, NewDraft } from '../../src/app/write-services.ts';
import { Secret } from '../../src/domain/secret.ts';
import { SPECIAL_USE, type WritePolicy } from '../../src/domain/contracts/writes.ts';
import type { FakeImapOptions } from '../support/fake-imap.ts';
import { FakeSmtpServer, type FakeSmtpOptions } from '../support/fake-smtp.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { mail, type MailOptions } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';
import { mailboxServer, cycle } from './harness.ts';

export const bounded = { timeout: 45_000 };
export const day = 86_400_000;
export const outgoing = { kind: 'new', accountId: 'primary', to: ['first@example.test'], subject: 'Outgoing café', body: 'Thanks.\n\n.Regards, Zoë' } satisfies NewDraft;
export const code = async (preview: ApprovalPreview) => preview.payloadSha256.slice(0, 6);
export const noImapChange = /^(UID (MOVE|COPY|STORE|EXPUNGE)|APPEND|EXPUNGE|CLOSE|CREATE)$/;

export function sql(home: string) {
  return new DatabaseSync(join(home, 'mailtrix.db'), { timeout: 2000 });
}

export function rows(home: string, query: string, ...params: SQLInputValue[]) {
  using db = sql(home);
  return db.prepare(query).all(...params).map((row) => ({ ...row }));
}

export async function writeRig(t: TestContext, options: {
  skipInitialSync?: boolean; startMs?: number; imap?: Partial<FakeImapOptions>; services?: Partial<ServiceDeps>; engine?: Partial<EngineDeps>; address?: string;
} = {}) {
  const root = tempDir(t);
  const deps = { home: join(root, 'home'), kenotexDir: join(root, 'Kenotex'), clock: new FakeClock(options.startMs), credentials: new MemoryCredentialStore() };
  const { server, cert } = await mailboxServer(t, { extensions: ['MOVE', 'UIDPLUS', 'SPECIAL-USE'], ...options.imap });
  const folders = { archive: 'Saved', junk: 'Junk Box', trash: 'Bin', drafts: 'Unsent', sent: 'Dispatches' };
  for (const folder of Object.keys(folders) as (keyof typeof folders)[]) server.mailbox(folders[folder]).specialUse = SPECIAL_USE[folder];
  const services = createServices({ ...deps, ...options.services });
  t.after(() => services.close());
  const account = { id: 'primary', address: options.address ?? 'user@example.test', host: server.host, port: server.port, username: server.user, tlsMode: 'tls' as const, trustedCertPem: cert.cert };
  const password = new Secret(server.password);
  await services.accounts.add(account, password);
  const notifier = new RecordingNotifier();
  const engine = await createEngine({ ...deps, notifier, random: () => 0.5, ...options.engine });
  t.after(() => engine.stop());
  if (!options.skipInitialSync) await cycle(engine);
  async function receive(opts: MailOptions = {}) {
    await deps.clock.advance(1000);
    const subject = opts.subject ?? `Fixture ${server.inbox.messages.length + 1}`;
    const newest = () => rows(deps.home, 'SELECT id FROM messages WHERE account_id = ? ORDER BY id DESC LIMIT 1', account.id)[0]?.id;
    const before = newest();
    const remote = server.inbox.append(mail({ ...opts, to: opts.to ?? account.address, subject }), { internalDate: deps.clock.now() });
    await cycle(engine);
    // Not by subject: storage cleans it.
    const id = newest();
    assert.ok(id !== undefined && id !== before, 'source message was synced');
    return { id: String(id), remote };
  }
  async function smtp(extra: Partial<FakeSmtpOptions> = {}) {
    const server = await FakeSmtpServer.start({ ...cert, user: account.username, password: password.reveal(), security: 'tls', ...extra });
    t.after(() => server.stop());
    return server;
  }
  async function configureSmtp(server: FakeSmtpServer, mode: 'tls' | 'starttls' = 'tls', sentCopy: 'append' | 'server' = 'append') {
    await services.accounts.setSmtp(account.id, { host: server.host, port: server.port, tlsMode: mode, trustedCertPem: cert.cert, sentCopy });
  }
  const policy = (level: WritePolicy) => services.accounts.setWritePolicy(account.id, level, { confirm: async () => account.id });
  return {
    ...deps, account, password, engine, services, receive, smtp, configureSmtp, policy, server, cert, folders, notifier,
    rows: (query: string, ...params: SQLInputValue[]) => rows(deps.home, query, ...params),
    run: () => cycle(engine), approve: (id: string) => services.approvals.approve(id, code),
    changes: () => server.commands.filter(({ name }) => noImapChange.test(name)),
  };
}
