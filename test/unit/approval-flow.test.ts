import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { OAuthLogin } from '../../src/app/login.ts';
import { createRequestTools } from '../../src/app/request-tools.ts';
import { createServices } from '../../src/app/services.ts';
import type { ApprovalPreview } from '../../src/app/write-services.ts';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { MailtrixError } from '../../src/domain/errors.ts';
import { openRequestWriter } from '../../src/storage/request-writer.ts';
import type { FakeOAuth } from '../support/fake-oauth.ts';
import { mail } from '../support/mail.ts';
import { gmailHome, graphHome, imapHome, type testHome } from './support.ts';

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

test('Gmail: approvals and account tests of one instance share the quota of the account', async (t) => {
  const f = await gmailHome(t);
  await ready(t, f, f.oauth, f.gmail.address);
  await f.clock.advance(60_000);
  const waits: number[] = [];
  const sleep = f.clock.sleep.bind(f.clock);
  let waiting = () => {};
  f.clock.sleep = (ms, signal) => { waits.push(ms); const pending = sleep(ms, signal); waiting(); return pending; };
  for (let sent = 0; sent < LIMITS.gmailUnitsPerMinute / 100; sent += 1) {
    const draft = await f.services.drafts.create({ accountId: 'a', kind: 'new', to: ['ann@shop.test'], subject: `Mail ${sent}`, body: 'Hello' });
    assert.equal((await f.services.approvals.approve(f.services.drafts.send(draft.id).approvalId, code)).outcome, 'done');
  }
  assert.deepEqual(waits, []);
  const slept = new Promise<void>((resolve) => { waiting = resolve; });
  const testing = f.services.accounts.test('a');
  await Promise.race([slept, testing]);
  assert.deepEqual(waits, [60_000]);
  await f.clock.advance(60_000);
  await testing;
});

test('removing an account ends in the log what a dead process has left', async (t) => {
  const f = await imapHome(t, { extensions: ['MOVE', 'UIDPLUS'] });
  f.receive({ from: 'Ann <ann@shop.test>', subject: 'Offer' });
  f.server.mailbox('Old');
  await f.services.accounts.setWritePolicy('a', 'triage_actions', { confirm: async () => 'a' });
  await f.services.accounts.setFolder('a', 'archive', 'Old');
  await (await f.engine()).runOnce({ force: true });
  const ids: string[] = [];
  for (const [at, request] of [['operation.before_dispatch', f.services.mail.archive('1')], ['operation.dispatched', f.services.mail.label('1', 'later')]] as const) {
    const dying = createServices({ home: f.home, clock: f.clock, credentials: f.credentials, http: f.net.transport, checkpoint: (name) => { if (name === at) throw new Error('killed'); } });
    t.after(() => dying.close());
    await assert.rejects(dying.approvals.approve(request.approvalId, code), /killed/);
    ids.push(request.approvalId);
  }
  await f.clock.advance(LIMITS.operationClaimMs);
  await f.services.accounts.remove('a');
  assert.deepEqual(f.rows("SELECT account_id, message_id, approval_id, outcome FROM audit_log WHERE event = 'operation.finished' ORDER BY id"), [`a 1 ${ids[0]} failed:timeout`, `a 1 ${ids[1]} unknown`]);
  assert.equal(f.services.audit.verify().ok, true);
});

test('mail that is moved after the request is left alone, and mail of a tracked label or folder is found there', async (t) => {
  const g = await gmailHome(t);
  const message = g.gmail.deliver(offer());
  const gmail = await ready(t, g, g.oauth, g.gmail.address);
  const deletion = gmail.tools.delete_email({ message_id: '1' }).approval_id;
  g.gmail.removeLabels(message.id, 'INBOX');
  assert.equal((await g.services.approvals.approve(deletion, code)).outcome, 'gone');
  assert.ok(!g.gmail.messages.get(message.id)!.labels.has('TRASH'));

  const f = await graphHome(t);
  const original = f.graph.deliver(offer());
  const graph = await ready(t, f, f.oauth, f.graph.address);
  const erasing = graph.tools.delete_email({ message_id: '1', permanent: true }).approval_id;
  const labelling = graph.tools.apply_label({ message_id: '1', label: 'Later' }).approval_id;
  const { folderId } = original;
  f.graph.move(original.id, f.graph.createFolder('Kept').id);
  assert.equal((await f.services.approvals.approve(erasing, code)).outcome, 'gone');
  assert.ok(f.graph.messages.has(original.id));
  f.graph.move(original.id, folderId);
  assert.equal((await f.services.approvals.approve(labelling, code)).outcome, 'done');
});

test('Gmail: an account that syncs only a label knows about the inbox too, so mail that went into it or out of it is left alone', async (t) => {
  const f = await gmailHome(t, ['Work']);
  const work = f.gmail.createLabel('Work');
  f.gmail.createLabel('Later');
  const message = f.gmail.deliver(offer(), { labels: [work] });
  const { engine, tools } = await ready(t, f, f.oauth, f.gmail.address);
  const mutations = () => f.gmail.host.count(({ method }) => method !== 'GET');
  const outcomes = async (ids: string[]) => { const ends: string[] = []; for (const id of ids) ends.push((await f.services.approvals.approve(id, code)).outcome); return ends; };
  const ask = () => [tools.apply_label({ message_id: '1', label: 'Later' }), tools.archive_email({ message_id: '1' }), tools.quarantine_email({ message_id: '1' }), tools.delete_email({ message_id: '1' })].map((made) => made.approval_id);
  const outside = ask();
  f.gmail.addLabels(message.id, 'INBOX');
  assert.deepEqual([await outcomes(outside), mutations()], [['gone', 'gone', 'gone', 'gone'], 0]);
  // The change feed tells of it, and new requests are for the inbox.
  await engine.runOnce({ force: true });
  const inside = ask();
  f.gmail.removeLabels(message.id, 'INBOX');
  assert.deepEqual([await outcomes(inside), mutations()], [['gone', 'already_done', 'gone', 'gone'], 0]);
  await engine.runOnce({ force: true });
  assert.deepEqual([await outcomes([ask()[2]!]), mutations(), message.labels.has('SPAM')], [['done'], 1, true]);
});
