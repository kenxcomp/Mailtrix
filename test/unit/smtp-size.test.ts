import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openSmtp, sendMail } from '../../src/providers/smtp/client.ts';
import { readSizeOffer } from '../../src/providers/smtp/size.ts';
import { transferTime } from '../../src/providers/transfer-time.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeSmtpServer } from '../support/fake-smtp.ts';

const cert = selfSignedCert();
const message = (bytes: number) => Buffer.from(`Subject: x\r\n\r\n${'.'.repeat(60)}\r\n`.padEnd(bytes - 2, 'x') + '\r\n');

async function server(t: TestContext) {
  const smtp = await FakeSmtpServer.start({ security: 'tls', ...cert });
  t.after(() => smtp.stop());
  const send = async (mime: Buffer, idleMs = 1_000): Promise<string> => {
    let dispatched = false;
    const timings = { socketIdleTimeoutMs: idleMs };
    const session = await openSmtp({ host: smtp.host, port: smtp.port, tlsMode: 'tls', username: smtp.user, trustedCertPem: cert.cert, sentCopy: 'server' }, new Secret(smtp.password), new AbortController().signal, timings);
    try {
      await sendMail(session, { mime, from: 'a@x.test', recipients: ['b@x.test'] }, async () => { dispatched = true; }, timings);
      return 'sent';
    } catch (error) { return `${(error as MailtrixError).code}${dispatched ? '' : ' before dispatch'}`; } finally { session.connection.quit(); }
  };
  return { smtp, send, mailFrom: () => smtp.commands.find(({ name }) => name === 'MAIL')?.line };
}

test('the size is compared before anything is sent, and named if the server asks for it', async (t) => {
  const { smtp, send, mailFrom } = await server(t);
  assert.equal(await send(message(1000)), 'sent');
  assert.equal(mailFrom(), 'MAIL FROM:<a@x.test>');
  smtp.commands.length = 0;
  smtp.sizeLimit = 1000;
  assert.equal(await send(message(1000)), 'sent');
  assert.equal(mailFrom(), 'MAIL FROM:<a@x.test> SIZE=1000');
  smtp.commands.length = 0;
  assert.equal(await send(message(1001)), 'message_too_large before dispatch');
  assert.equal(smtp.count('MAIL'), 0);
  smtp.sizeLimit = null;
  for (const name of ['MAIL', 'DATA', 'MESSAGE'] as const) {
    smtp.fault = (command) => (command.name === name ? { kind: 'raw', bytes: '552 5.3.4 too big\r\n' } : undefined);
    assert.equal(await send(message(100)), 'message_too_large', name);
  }
  assert.deepEqual([['SIZE', []], ['SIZE', ['0']], ['SIZE', ['10']], ['X', []]].map(([name, values]) => readSizeOffer(new Map([[name as string, values as string[]]])).max), [null, null, 10, null]);
});

test('a slow but steady upload has as long as its size needs, a server that stops has not', async (t) => {
  assert.equal(transferTime(0), 60_000);
  assert.equal(transferTime(LIMITS.transferBytesPerSecond * 3), 63_000);
  const { smtp, send } = await server(t);
  smtp.onText = () => delay(4);
  const started = performance.now();
  assert.equal(await send(message(6 * 1024 * 1024), 200), 'sent');
  assert.ok(performance.now() - started > 200, 'longer than an ordinary answer may take');
  smtp.onText = null;
  smtp.fault = ({ name }) => (name === 'MESSAGE' ? { kind: 'hang' } : undefined);
  assert.equal(await send(message(1000), 200), 'outcome_unknown');
});

test('a connection that is lost in the middle of the text is unclear', async (t) => {
  const { smtp, send } = await server(t);
  smtp.fault = ({ name }) => (name === 'DATA' ? { kind: 'cut-text', after: 1_000_000 } : undefined);
  assert.equal(await send(message(6 * 1024 * 1024), 200), 'outcome_unknown');
});
