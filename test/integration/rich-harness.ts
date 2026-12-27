import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { simpleParser } from 'mailparser';
import { FakeZone } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { tempDir } from '../support/system.ts';
import { digest, hub } from './hub-harness.ts';
import { vendorRig } from './vendor-harness.ts';

export function fixtureFile(t: TestContext, name: string, bytes: string | Uint8Array) {
  const path = join(tempDir(t), name);
  writeFileSync(path, bytes);
  return path;
}

export async function smtpHub(t: TestContext, options?: Parameters<typeof hub>[1], smtpOptions?: Parameters<Awaited<ReturnType<typeof hub>>['smtp']>[0]) {
  const r = await hub(t, options);
  const smtp = await r.smtp(smtpOptions);
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  return { ...r, smtp };
}

export async function vendorMail(t: TestContext, provider: 'gmail' | 'outlook', attachments: NonNullable<Parameters<typeof mail>[0]>['attachments'] = []) {
  const r = vendorRig(t, { zone: new FakeZone('UTC').read });
  const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
  await r.add(oauth, api.address);
  const first = api.deliver(mail({ to: api.address, subject: 'Vendor original', text: '**Untrusted original**', attachments }));
  const engine = await r.engine();
  assert.equal((await engine.runOnce({ force: true })).accounts[0]?.ok, true);
  const id = r.rows("SELECT id FROM messages WHERE subject='Vendor original'")[0]?.id;
  assert.ok(id);
  await r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'gated_send', { login, confirm: async () => provider }));
  return { ...r, api, first, id: String(id), engine };
}

export async function assertRich(bytes: Buffer, files: [string, string | Buffer][], options: { unordered?: boolean } = {}) {
  const parsed = await simpleParser(bytes);
  assert.match(String(parsed.html), /<strong>Approved<\/strong>/);
  assert.match(parsed.text ?? '', /Approved/);
  const received = parsed.attachments.map((file) => [file.filename, digest(file.content)]);
  const expected = files.map(([name, content]) => [name, digest(content)]);
  assert.deepEqual(options.unordered ? received.sort() : received, options.unordered ? expected.sort() : expected);
}
