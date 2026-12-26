import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createLogger } from '../../src/app/logger.ts';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { FakeChannels, FEISHU_URL, TELEGRAM_TOKEN, WEBHOOK_URL } from '../support/fake-channels.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { lockableKeychain } from '../support/lockable-keychain.ts';
import { NOT_MACOS, tempDir } from '../support/system.ts';
import { answer, bounded, cycle } from './harness.ts';
import { mcp } from './mcp-client.ts';
import { vendorRig } from './vendor-harness.ts';

test('KEY-04 OAuth and channel canaries never reach files, logs, errors, model prompts or MCP', bounded, async (t) => {
  const logs: string[] = [];
  const redactor = createRedactor();
  const logger = createLogger((line) => { logs.push(line); }, redactor);
  const r = vendorRig(t, { redactor, logger });
  const { oauth, api } = await r.gmail();
  const graph = await r.graph();
  const fake = await FakeChannels.start(r.net);
  const signing = 'test-signing-secret-canary';
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  model.reply = () => ({ body: answer() });
  await r.services.llm.add({ id: 'model', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
  await r.add(oauth, api.address, { llmProfileId: 'model' });
  graph.oauth.deviceAnswer.verification_uri = 'https://foreign.example.test/device';
  await assert.rejects(r.services.accounts.addOAuth(r.input(graph.oauth, graph.api.address), {
    method: 'device_code', prompt() { throw new Error('foreign verification address was displayed'); },
  }), (error: unknown) => {
    const code = (error as { code?: string }).code;
    if (code === 'not_implemented') throw error;
    return code === 'oauth_failed';
  });
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL, secret: signing });
  await r.services.channels.add({ id: 'bot', kind: 'telegram', chatId: '42' }, { token: TELEGRAM_TOKEN });
  await r.services.channels.add({ id: 'team', kind: 'feishu' }, { url: FEISHU_URL });
  const canaries = [...oauth.secrets, ...graph.oauth.secrets, oauth.clientSecret!, WEBHOOK_URL, FEISHU_URL, TELEGRAM_TOKEN, signing];
  const echo = canaries.join(' ');
  fake.webhook.intercept = () => ({ status: 400, body: echo });
  fake.telegram.intercept = () => ({ json: { ok: false, description: echo } });
  fake.feishu.intercept = () => ({ json: { code: 19021, msg: echo } });
  const observed: string[] = [];
  for (const id of ['hook', 'bot', 'team']) {
    await assert.rejects(r.services.channels.test(id), (error: unknown) => {
      observed.push(String(error), JSON.stringify(error));
      return (error as { code?: string }).code === 'channel_rejected';
    });
  }
  const engine = await r.engine();
  await cycle(engine, 'gmail');
  await r.clock.advance(1000);
  api.deliver(mail({ subject: 'canary scan mail', to: api.address }));
  await cycle(engine, 'gmail');
  assert.equal(model.requests.length, 1);
  observed.push(model.requests[0]!.body);
  const root = tempDir(t);
  const client = await mcp(t, { MAILTRIX_HOME: r.home, MAILTRIX_KEYCHAIN: join(root, 'absent-keychain'), MAILTRIX_NOTIFIER: 'none',
    MAILTRIX_LAUNCH_AGENTS_DIR: join(root, 'agents') });
  for (const tool of ['list_accounts', 'list_unread', 'list_rules', 'list_digest_sections'] as const) {
    observed.push((await client.raw(tool, {})).text);
  }
  const files = (dir: string): Buffer[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [readFileSync(join(dir, entry.name))]);
  const surfaces = Buffer.concat([...files(r.home), Buffer.from([...observed, ...logs].join('\n'))]);
  for (const value of canaries) {
    for (const representation of [value, encodeURIComponent(value), Buffer.from(value).toString('base64url'), Buffer.from(value).toString('hex')]) {
      assert.ok(!surfaces.includes(representation), 'a secret canary appeared on an observable surface');
    }
  }
});

test('KEY-04 real throwaway keychain operations pass no OAuth or channel canary in process arguments', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = lockableKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain.path, securityPath: keychain.securityPath });
  const r = vendorRig(t, { credentials });
  const { oauth, api } = await r.gmail();
  await FakeChannels.start(r.net);
  await r.add(oauth, api.address);
  await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL, secret: 'signer-fixture-canary' });
  await r.services.channels.test('hook');
  await r.services.channels.remove('hook');
  assert.ok(keychain.itemCommands().some(([command]) => command === '-i'));
  const args = JSON.stringify(keychain.calls());
  for (const secret of [...oauth.secrets, oauth.clientSecret!, WEBHOOK_URL, 'signer-fixture-canary']) {
    assert.ok(!args.includes(secret) && !args.includes(Buffer.from(secret).toString('base64url')), 'a canary appeared in process arguments');
  }
});
