import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { OAuthLogin } from '../../src/app/login.ts';
import { createRequestTools } from '../../src/app/request-tools.ts';
import { createServices } from '../../src/app/services.ts';
import type { ApprovalPreview } from '../../src/app/write-services.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { openRequestWriter } from '../../src/storage/request-writer.ts';
import type { FakeOAuth } from '../support/fake-oauth.ts';
import { mail } from '../support/mail.ts';
import { gmailHome, graphHome, type testHome } from './support.ts';

const code = async ({ payloadSha256 }: ApprovalPreview) => payloadSha256.slice(0, 6);
const offer = () => mail({ from: 'Ann <ann@shop.test>', subject: 'Offer', text: 'Can you come?' });

/** The account may do everything, has the mail, and an agent works beside two processes of the user. */
async function ready(t: TestContext, f: ReturnType<typeof testHome>, oauth: FakeOAuth, mailbox: string) {
  const login: OAuthLogin = { method: 'loopback', prompt: (prompt) => { if (prompt.kind === 'url') void oauth.browse(prompt.url, { mailbox }); } };
  await f.services.accounts.setWritePolicy('a', 'gated_send', { login, confirm: async () => 'a' });
  const engine = await f.engine();
  await engine.runOnce({ force: true });
  const db = openRequestWriter(f.home);
  const second = createServices({ home: f.home, clock: f.clock, credentials: f.credentials, http: f.net.transport });
  t.after(() => { db.close(); second.close(); });
  const tools = createRequestTools(db, { clock: f.clock });
  /** Both processes show the preview before either of them decides. */
  const approveTwice = async (id: string) => {
    let waiting = 2;
    let go = () => {};
    const both = new Promise<void>((resolve) => { go = resolve; });
    const confirm = async (preview: ApprovalPreview) => { if ((waiting -= 1) === 0) go(); await both; return code(preview); };
    const results = await Promise.allSettled([f.services, second].map((services) => services.approvals.approve(id, confirm)));
    return results.map((result) => (result.status === 'fulfilled' ? result.value.outcome : (result.reason as MailtrixError).refusal)).sort();
  };
  const reply = () => tools.send_draft({ draft_id: tools.create_draft({ account_id: 'a', kind: 'reply', message_id: '1', body: 'I will come.' }).id }).approval_id;
  return { engine, tools, reply, approveTwice, verify: () => f.services.audit.verify() };
}

test('Gmail: what an agent asks for happens once, although two processes approve it at the same moment', async (t) => {
  const f = await gmailHome(t);
  const original = f.gmail.deliver(offer());
  const { engine, tools, reply, approveTwice, verify } = await ready(t, f, f.oauth, f.gmail.address);
  const sending = reply();
  await engine.runOnce({ force: true });
  assert.equal(f.gmail.sent.length, 0);
  assert.deepEqual(await approveTwice(sending), ['done', 'not_pending']);
  assert.deepEqual([f.gmail.sent.length, f.gmail.sent[0]!.threadId], [1, original.threadId]);
  assert.match(f.gmail.sent[0]!.raw.toString(), /^To: ann@shop\.test\r$/m);
  const deletion = tools.delete_email({ message_id: '1' }).approval_id;
  assert.ok(!f.gmail.messages.get(original.id)!.labels.has('TRASH'));
  assert.deepEqual(await approveTwice(deletion), ['done', 'not_pending']);
  assert.ok(f.gmail.messages.get(original.id)!.labels.has('TRASH'));
  assert.equal(verify().ok, true);
});

test('Graph: a mail is sent and one is erased, each once, and nothing repeats them later', async (t) => {
  const f = await graphHome(t);
  const original = f.graph.deliver(offer());
  const { engine, tools, reply, approveTwice, verify } = await ready(t, f, f.oauth, f.graph.address);
  assert.deepEqual(await approveTwice(reply()), ['done', 'not_pending']);
  assert.deepEqual(await approveTwice(tools.delete_email({ message_id: '1', permanent: true }).approval_id), ['done', 'not_pending']);
  await f.clock.advance(60 * 60 * 1000);
  await engine.runOnce({ force: true });
  assert.deepEqual([f.graph.sent.length, f.graph.messages.has(original.id)], [1, false]);
  assert.equal(verify().ok, true);
});
