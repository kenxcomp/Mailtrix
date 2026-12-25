import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { MockHttpServer } from '../support/fakes.ts';
import { mail } from '../support/mail.ts';
import { cliEnv, NOT_MACOS, runCli } from '../support/system.ts';

const PASSWORD = 'canary-Pässword "7f3a"';
const KEY = 'canary-key-91bd';

/** Every form in which a secret could show up in a file or output. */
function forms(secret: string): string[] {
  const bytes = Buffer.from(secret);
  return [secret, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)];
}

test('mail goes through a model and secrets stay in the keychain, also when servers echo them', { skip: NOT_MACOS }, async (t) => {
  const env = cliEnv(t);
  const pair = selfSignedCert();
  const server = await FakeImapServer.start({ security: 'tls', ...pair, password: PASSWORD });
  const model = await MockHttpServer.start();
  t.after(async () => { await server.stop(); await model.stop(); });
  const pem = join(dirname(env.MAILTRIX_HOME), 'cert.pem');
  writeFileSync(pem, pair.cert);
  const outputs: string[] = [];
  const cli = async (args: string[], stdin?: string) => {
    const result = await runCli(env, args, stdin === undefined ? {} : { stdin });
    outputs.push(result.stdout, result.stderr);
    return result;
  };
  const answer = { category: 'work', severity: 'urgent', summary: 'Pay <now>', reason: 'asked to' };
  model.reply = () => ({ body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(answer) } }] }) });

  assert.equal((await cli(['llm', 'add', '--id', 'mock', '--provider', 'openai-compatible', '--base-url', `${model.url}/v1`, '--model', 'm', '--local', '--yes', '--key-stdin'], KEY)).code, 0);
  assert.equal((await cli(['llm', 'test', 'mock'])).code, 0);
  assert.equal((await cli(['account', 'add', '--id', 'work', '--address', server.user, '--host', server.host, '--port', String(server.port), '--trust-cert', pem, '--llm', 'mock', '--password-stdin'], PASSWORD)).code, 0);
  assert.equal((await cli(['sync', '--once'])).code, 0);
  server.inbox.append(mail({ subject: 'Invoice', text: 'please pay' }));
  assert.equal((await cli(['sync', '--once'])).code, 0);
  assert.equal(model.requests.length, 2);
  assert.match(model.requests[1]!.body, /please pay/);
  assert.deepEqual(env.notifications().map((n) => [n.kind, n.severity]), [['message', 'urgent']]);
  assert.match((await cli(['unread'])).stdout, /Pay <now>/);

  // The model fails and repeats the key, then the mail server refuses the login and repeats the password.
  model.reply = (request) => ({ status: 401, body: JSON.stringify({ error: { message: `bad key ${String(request.headers['authorization'])} ${KEY}` } }) });
  server.inbox.append(mail({ subject: 'Second' }));
  assert.equal((await cli(['llm', 'test', 'mock'])).code, 1);
  assert.equal((await cli(['sync', '--once'])).code, 0);
  server.fault = (c) => (c.name === 'LOGIN' || c.name === 'AUTHENTICATE' ? { kind: 'reply', tagged: `NO [AUTHENTICATIONFAILED] ${c.line} ${PASSWORD}` } : undefined);
  assert.equal((await cli(['account', 'test', 'work'])).code, 5);
  assert.equal((await cli(['sync', '--once', '--json'])).code, 5);
  await cli(['doctor']);
  await cli(['account', 'list', '--json']);

  const files = readdirSync(env.MAILTRIX_HOME).map((name) => [name, readFileSync(join(env.MAILTRIX_HOME, name))] as const);
  for (const form of [...forms(PASSWORD), ...forms(KEY)]) {
    for (const output of [...outputs, JSON.stringify(env.notifications()), ...model.requests.map((r) => r.body + r.url)]) assert.ok(!output.includes(form), form);
    for (const [name, content] of files) assert.ok(!content.includes(form), `${name}: ${form}`);
  }
  const db = new DatabaseSync(join(env.MAILTRIX_HOME, 'mailtrix.db'), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT engine, fallback_reason FROM triage_results ORDER BY message_id').all().map((r) => ({ ...r })), [
    { engine: 'llm', fallback_reason: null }, { engine: 'rules', fallback_reason: 'llm_invalid_output' },
  ]);
});
