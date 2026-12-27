import assert from 'node:assert/strict';
import test from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { fixtureFile, vendorMail } from './rich-harness.ts';
import { bounded, code, outgoing } from './write-harness.ts';

const preparation = [
  ['draft creation', (m: string, p: string) => m === 'POST' && p.endsWith('/me/messages')],
  ['small attachment', (m: string, p: string) => m === 'POST' && p.endsWith('/attachments')],
  ['upload session', (m: string, p: string) => m === 'POST' && p.endsWith('/createUploadSession')],
  ['first upload piece', (m: string) => m === 'PUT'],
  ['final upload piece', (m: string) => m === 'PUT', 2],
  ['draft comparison', (m: string, p: string) => m === 'GET' && /\/messages\/[^/]+$/.test(p)],
  ['attachment comparison', (m: string, p: string) => m === 'GET' && p.endsWith('/attachments')],
] as const;

for (const [step, matches, occurrence = 1] of preparation) {
  for (const fault of ['refusal', 'transport timeout', 'drafts_only', 'read_only'] as const) {
    test(`WGRAPH-02 ${fault} at ${step} never sends and cleans up only an eligible writer draft`, bounded, async (t) => {
      const r = await vendorMail(t, 'outlook');
      assert.ok(r.api instanceof FakeGraph);
      const api = r.api;
      const userDraft = api.deliver('Subject: User draft\r\n\r\nKeep me.', { folderId: api.wellKnown('drafts', 'Drafts').id, isDraft: true });
      let seen = false;
      let matched = 0;
      const take = (method: string, path: string) => {
        if (seen || !matches(method, path) || ++matched !== occurrence) return false;
        seen = true;
        return true;
      };
      const services = createServices({ ...r, http: async (request, signal) => {
        if (fault === 'transport timeout' && take(request.method, new URL(request.url).pathname)) {
          throw new MailtrixError('timeout', 'Injected provider timeout', { requestSent: false });
        }
        return r.http(request, signal);
      } });
      t.after(() => services.close());
      for (const host of [api.host, ...api.uploads.values()]) {
        if (fault === 'refusal') host.intercept = ({ method, url }) => take(method, url.pathname) ? { status: 400 } : undefined;
        if (fault === 'drafts_only' || fault === 'read_only') host.after = async ({ method, url }) => {
          if (take(method, url.pathname)) await r.services.accounts.setWritePolicy('outlook', fault);
          return undefined;
        };
      }
      const draft = await services.drafts.create({ ...outgoing, accountId: 'outlook' }, [
        fixtureFile(t, 'small.txt', 'small'), fixtureFile(t, 'large.zip', Buffer.alloc(3_500_000, 0xca)),
      ]);
      const result = await services.approvals.approve(services.drafts.send(draft.id).approvalId, code);
      assert.ok(seen, 'reached the selected provider boundary');
      assert.equal(result.state, 'failed');
      assert.deepEqual(api.sent, []);
      assert.equal(api.host.count(({ method, url }) => method === 'POST' && /\/(send|sendMail)$/.test(url.pathname)), 0);
      assert.equal(api.messages.has(userDraft.id), true);
      const own = api.drafts[0]?.id;
      const deleted = api.host.requests.filter(({ method }) => method === 'DELETE');
      if (own === undefined || fault === 'read_only') {
        assert.deepEqual(deleted, []);
        if (own) assert.equal(api.messages.has(own), true);
      } else {
        assert.deepEqual(deleted.map(({ url }) => decodeURIComponent(url.pathname.split('/').at(-1)!)), [own]);
        assert.equal(api.messages.has(own), false);
      }
    });
  }
}

for (const [checkpoint, expected, sends] of [
  ['operation.before_dispatch', 'failed', 0], ['operation.dispatched', 'unknown', 0], ['operation.answered', 'unknown', 1],
] as const) {
  test(`WGRAPH-02 recovery after ${checkpoint} is ${expected} and never repeats send`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    const api = r.api;
    const crash = new Error('Test writer interrupted');
    const services = createServices({ ...r, checkpoint(name) { if (name === checkpoint) throw crash; } });
    t.after(() => services.close());
    const draft = await services.drafts.create({ ...outgoing, accountId: 'outlook' }, [
      fixtureFile(t, 'large.zip', Buffer.alloc(3_500_000, 0xce)),
    ]);
    const receipt = services.drafts.send(draft.id);
    await assert.rejects(services.approvals.approve(receipt.approvalId, code), (error) => error === crash);
    await r.engine.stop();
    await r.clock.jump(21 * 60_000);
    const { createEngine } = await import('../../src/app/engine.ts');
    const recovered = await createEngine(r);
    t.after(() => recovered.stop());
    await recovered.runOnce({ force: true });
    assert.deepEqual(r.rows('SELECT state FROM operations WHERE approval_id=?', receipt.approvalId), [{ state: expected }]);
    assert.equal(api.sent.length, sends);
    assert.equal(api.host.count(({ method }) => method === 'DELETE'), 0);
  });
}

for (const cleanup of ['certain deletion', 'unclear deletion'] as const) {
  test(`WGRAPH-02 a provider save that fails after draft creation ends with ${cleanup} and no second draft`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    const api = r.api;
    let lostDeletion = false;
    api.host.intercept = ({ method, url }) => {
      if (method === 'POST' && url.pathname.endsWith('/attachments')) return { status: 400 };
      if (lostDeletion && method === 'GET') return 'drop';
    };
    if (cleanup === 'unclear deletion') api.host.after = ({ method }) => {
      if (method !== 'DELETE') return undefined;
      lostDeletion = true;
      return 'drop';
    };
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook', saveTo: 'provider' }, [
      fixtureFile(t, 'moderate.pdf', Buffer.alloc(2_000_000, 0x11)),
    ]);
    await r.engine.runOnce({ force: true });
    if (cleanup === 'unclear deletion') {
      assert.equal(r.services.drafts.get(draft.id).saveState, 'unknown');
      await r.engine.runOnce({ force: true });
      assert.equal(api.drafts.length, 1);
    } else {
      // Nothing is left behind, so the daemon tries a save that failed again as before, up to its limit.
      for (let pass = 0; pass < 10 && r.services.drafts.get(draft.id).saveState === 'pending'; pass += 1) {
        assert.deepEqual(api.drafts.filter(({ id }) => api.messages.has(id)), []);
        await r.clock.jump(3600_000);
        await r.engine.runOnce({ force: true });
      }
      assert.equal(r.services.drafts.get(draft.id).saveState, 'failed');
      assert.ok(api.drafts.length >= 1);
      assert.deepEqual(api.drafts.filter(({ id }) => api.messages.has(id)), []);
    }
    assert.deepEqual(api.sent, []);
  });
}

test('WGRAPH-02 a changed mailbox draft survives a timed-out first comparison and cannot be sent', bounded, async (t) => {
  const r = await vendorMail(t, 'outlook');
  assert.ok(r.api instanceof FakeGraph);
  const api = r.api;
  let timedOut = false;
  const services = createServices({ ...r, http: async (request, signal) => {
    if (!timedOut && request.method === 'GET' && /\/messages\/[^/]+$/.test(new URL(request.url).pathname)) {
      timedOut = true;
      api.edit(api.drafts[0]!.id, (content) => { content.body.content = 'Outlook edit'; });
      throw new MailtrixError('timeout', 'Comparison response timed out', { requestSent: true });
    }
    return r.http(request, signal);
  } });
  t.after(() => services.close());
  const draft = await services.drafts.create({ ...outgoing, accountId: 'outlook' }, [fixtureFile(t, 'large.pdf', Buffer.alloc(2_000_000, 0xa2))]);
  const result = await services.approvals.approve(services.drafts.send(draft.id).approvalId, code);
  assert.equal(timedOut, true);
  assert.equal(result.state, 'failed');
  assert.equal(api.messages.get(api.drafts[0]!.id)?.content?.body.content, 'Outlook edit');
  assert.equal(api.host.count(({ method }) => method === 'DELETE'), 0);
  assert.deepEqual(api.sent, []);
});
