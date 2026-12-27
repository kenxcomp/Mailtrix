import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { OutgoingMessage } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import { createGmailWriter } from '../../src/providers/gmail/writer.ts';
import { FakeClock, messageDispatch } from '../support/fakes.ts';
import { FakeGmail } from '../support/fake-gmail.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { VendorNet } from '../support/vendor-net.ts';

async function gmail(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, 'gmail', clock);
  const api = await FakeGmail.start(net, oauth, clock);
  const { access_token } = oauth.issue(api.address, undefined, 'https://www.googleapis.com/auth/gmail.modify');
  const tokens = { get: async () => new Secret(access_token), replace: async () => new Secret(access_token) };
  const writer = createGmailWriter({ http: net.transport, clock, tokens, signal: new AbortController().signal, timeoutMs: 5_000 }, 'gated_send');
  return { api, writer };
}
function message(size: number, thread: string | null): OutgoingMessage {
  const head = 'Subject: files\r\n\r\n';
  const mime = Buffer.from(head + 'x'.repeat(size - head.length));
  return { mime, parts: { mime, to: ['b@x.test'], cc: [], files: [] }, subject: 'files', from: 'a@x.test', recipients: ['b@x.test'], thread, folder: null, sentCopy: 'provider' };
}

test('a message above the limit goes as one upload with its thread, and both forms store the same bytes', async (t) => {
  const { api, writer } = await gmail(t);
  const { threadId } = api.deliver('Subject: first\r\n\r\nhi');
  let dispatched = 0;
  const dispatch = messageDispatch(() => { dispatched += 1; });
  const messages = [message(LIMITS.gmailInlineMaxBytes, threadId), message(LIMITS.gmailInlineMaxBytes + 1, threadId), message(LIMITS.gmailInlineMaxBytes + 1, null)];
  for (const one of messages) { await writer.send(one, dispatch); await writer.saveDraft(one, dispatch); }
  assert.deepEqual(api.ways, ['inline', 'inline', 'upload', 'upload', 'upload', 'upload']);
  for (const list of [api.sent, api.drafts]) {
    assert.ok(list.every(({ raw }, index) => raw.equals(messages[index]!.mime)));
    assert.deepEqual(list.map((one) => one.threadId === threadId), [true, true, false]);
  }
  assert.equal(dispatched, 6);
});

test('the size counts like any other refusal: certain, and with its own code', async (t) => {
  const { api, writer } = await gmail(t);
  api.host.intercept = () => ({ status: 413 });
  await assert.rejects(writer.send(message(LIMITS.gmailInlineMaxBytes + 1, null), messageDispatch(() => {})), { code: 'message_too_large' });
  api.host.intercept = () => 'drop';
  await assert.rejects(writer.send(message(LIMITS.gmailInlineMaxBytes + 1, null), messageDispatch(() => {})), { code: 'outcome_unknown' });
  assert.equal(api.host.requests.length, 2);
});
