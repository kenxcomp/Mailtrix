import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { SQLInputValue } from 'node:sqlite';
import { createEngine, type EngineDeps } from '../../src/app/engine.ts';
import { createServices, type NewAccount } from '../../src/app/services.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer, type FakeImapOptions } from '../support/fake-imap.ts';
import { FakeClock, MemoryCredentialStore, RecordingNotifier, MockHttpServer } from '../support/fakes.ts';
import { mail, type MailOptions } from '../support/mail.ts';

export const bounded = { timeout: 45_000 };
export const force = { force: true };
export const login = /^(LOGIN|AUTHENTICATE)$/;
export const sourceFetch = (command: { name: string; args: string }) =>
  command.name === 'UID FETCH' && /BODY\.PEEK/i.test(command.args);

export async function mailboxServer(t: TestContext, options: Partial<FakeImapOptions> = {}) {
  const cert = selfSignedCert();
  const server = await FakeImapServer.start({ security: 'tls', ...cert, ...options });
  t.after(() => server.stop());
  return { server, cert };
}

export async function rig(t: TestContext, options: Partial<NewAccount> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mailtrix-integration-'));
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const notifier = new RecordingNotifier();
  const { server, cert } = await mailboxServer(t);
  const deps = { home, clock, credentials };
  const services = createServices(deps);
  cleanups.push(() => services.close());
  const account: NewAccount = {
    id: 'primary', address: 'user@example.test', host: server.host, port: server.port,
    tlsMode: 'tls', username: server.user, trustedCertPem: cert.cert, ...options,
  };
  const password = new Secret(server.password);
  await services.accounts.add(account, password);
  async function engine(overrides: Partial<EngineDeps> = {}) {
    const instance = await createEngine({ ...deps, notifier, random: () => 0.5, ...overrides });
    cleanups.push(() => instance.stop());
    return instance;
  }
  function rows(sql: string, ...params: SQLInputValue[]) {
    const db = openDatabase(home, 'readonly');
    try { return db.prepare(sql).all(...params).map((row) => ({ ...row })); }
    finally { db.close(); }
  }
  function append(subject: string, opts: MailOptions = {}) {
    return server.inbox.append(mail({ subject, ...opts }), { internalDate: clock.now() });
  }
  return { ...deps, services, account, password, server, cert, notifier, engine, rows, append };
}
export type Rig = Awaited<ReturnType<typeof rig>>;
export const subjects = (r: Rig) => r.rows('SELECT subject FROM messages ORDER BY subject').map((x) => x.subject);
export const visible = (r: Rig) => r.rows(
  'SELECT subject FROM messages WHERE id IN (SELECT message_id FROM message_locations WHERE removed_at IS NULL) ORDER BY subject',
).map((x) => x.subject);

export async function mockModel(t: TestContext, r: Rig, options: { local?: boolean; dailyLimit?: number } = {}) {
  const http = await MockHttpServer.start();
  t.after(() => http.stop());
  await r.services.llm.add({
    id: 'model', provider: 'openai-compatible', baseUrl: http.url + '/v1',
    model: 'fixture-model', runsLocally: options.local ?? true,
    ...(options.dailyLimit === undefined ? {} : { dailyLimit: options.dailyLimit }),
  }, null);
  r.services.llm.assign(r.account.id, 'model');
  http.reply = () => ({ body: answer() });
  return http;
}

export function answer(value: unknown = { category: 'work', severity: 'important', summary: 'model summary', reason: 'model reason' }) {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(value) }, finish_reason: 'stop' }] });
}

export function completed(r: Rig) {
  return r.rows('SELECT m.subject, t.engine, t.category, t.severity, t.summary, t.fallback_reason FROM triage_results t JOIN messages m ON m.id=t.message_id ORDER BY m.subject');
}

export async function cycle(engine: Awaited<ReturnType<Rig['engine']>>, accountId = 'primary') {
  const report = await engine.runOnce(force);
  assert.equal(report.accounts.find((r) => r.accountId === accountId)?.ok, true, JSON.stringify(report));
}

/** Valid mail just under the size limit that keeps the parser busy for about a second. Use with a much shorter parse timeout. */
export function slowToParse(subject: string): Buffer {
  const head = `Subject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=gb18030\r\n\r\n`;
  return Buffer.from(head + 'a\n'.repeat((LIMITS.sourceMaxBytes - head.length) / 2 - 1));
}
