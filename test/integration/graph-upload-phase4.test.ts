import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeGraph } from '../support/fake-graph.ts';
import { digest } from './hub-harness.ts';
import { fixtureFile, vendorMail } from './rich-harness.ts';
import { bounded, code, outgoing } from './write-harness.ts';

test('WGRAPH-02 small messages send directly and large messages add small and ranged files to the writer draft', bounded, async (t) => {
  const r = await vendorMail(t, 'outlook');
  assert.ok(r.api instanceof FakeGraph);
  const api = r.api;
  const first = Buffer.alloc(600_000, 0x17);
  const second = Buffer.alloc(7_000_000, 0x18);
  const small = fixtureFile(t, 'small.pdf', first);
  const large = fixtureFile(t, 'large.zip', second);
  for (const files of [[small], [small, large]]) {
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, files);
    assert.equal((await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code)).state, 'done');
  }
  assert.equal(api.host.count(({ url, method }) => method === 'POST' && url.pathname.endsWith('/sendMail')), 1);
  assert.equal(api.host.count(({ url, method }) => method === 'POST' && url.pathname.endsWith('/send')), 1);
  assert.deepEqual(api.sent[1]?.content?.attachments.map(({ bytes, way }) => [digest(bytes), way]),
    [[digest(first), 'inline'], [digest(second), 'session']]);
  const parts = [...api.uploads.values()].flatMap(({ requests }) => requests);
  assert.deepEqual(parts.map(({ headers }) => headers['content-range']), ['bytes 0-3276799/7000000', 'bytes 3276800-6553599/7000000', 'bytes 6553600-6999999/7000000']);
  assert.ok(parts.every(({ headers, method }) => headers.authorization === undefined && method === 'PUT'));
});

for (const fault of ['attachment refusal', 'changed subject', 'read-only', 'lost send answer'] as const) {
  test(`WGRAPH-02 safety after ${fault} on the multi-request path`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    const api = r.api;
    const userDraft = api.deliver('From: user@example.test\r\nSubject: unrelated\r\n\r\nKeep', { folderId: api.wellKnown('drafts', 'Drafts').id, isDraft: true });
    if (fault === 'attachment refusal') api.host.intercept = ({ url, method }) => method === 'POST' && url.pathname.endsWith('/attachments') ? { status: 400 } : undefined;
    if (fault === 'lost send answer') api.host.after = ({ url }) => url.pathname.endsWith('/send') ? 'drop' : undefined;
    else api.host.after = async ({ url, method }) => {
      if (method !== 'POST' || !url.pathname.endsWith('/attachments')) return;
      if (fault === 'changed subject') api.edit(api.drafts[0]!.id, (content) => { content.subject = 'Changed in Outlook'; });
      if (fault === 'read-only') await r.services.accounts.setWritePolicy('outlook', 'read_only');
    };
    const files = [fixtureFile(t, 'moderate.pdf', Buffer.alloc(2_000_000, 0x38))];
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, files);
    const result = await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code);
    assert.equal(result.state, fault === 'lost send answer' ? 'unknown' : 'failed');
    const own = api.drafts[0]!.id;
    assert.equal(api.messages.has(userDraft.id), true);
    assert.equal(api.sent.length, fault === 'lost send answer' ? 1 : 0);
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/send')), fault === 'lost send answer' ? 1 : 0);
    const deletions = api.host.requests.filter(({ method }) => method === 'DELETE');
    assert.deepEqual(deletions.map(({ url }) => decodeURIComponent(url.pathname.split('/').at(-1)!)), fault === 'attachment refusal' ? [own] : []);
    assert.equal(api.messages.has(own), fault !== 'attachment refusal');
  });
}

test('WGRAPH-02 rejects an upload address outside the allowed origin without attempting it', bounded, async (t) => {
  const r = await vendorMail(t, 'outlook');
  assert.ok(r.api instanceof FakeGraph);
  const api = r.api;
  api.uploadOrigin = 'https://outlook.office.com.example.test';
  const file = fixtureFile(t, 'large.zip', Buffer.alloc(4_000_000, 0x17));
  const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, [file]);
  const result = await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code);
  assert.equal(result.state, 'failed');
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/createUploadSession')), 1);
  assert.equal(r.net.sent.filter(({ method }) => method === 'PUT').length, 0);
  assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/send')), 0);
  assert.equal(api.sent.length, 0);
  assert.equal(api.messages.has(api.drafts[0]!.id), false);
});

for (const field of ['recipients', 'body', 'attachments', 'between send attempts'] as const) {
  test(`WGRAPH-02 a mailbox edit of ${field} cannot be sent or deleted`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    const api = r.api;
    const edit = () => api.edit(api.drafts[0]!.id, (content) => {
      if (field === 'recipients') content.toRecipients[0]!.emailAddress.address = 'changed@example.test';
      if (field === 'body' || field === 'between send attempts') content.body.content = 'Changed body';
      if (field === 'attachments') content.attachments[0]!.name = 'Changed filename';
    });
    if (field === 'between send attempts') api.host.intercept = ({ url }) => {
      if (!url.pathname.endsWith('/send')) return;
      edit();
      return { status: 401 };
    };
    else api.host.after = ({ method, url }) => {
      if (method === 'POST' && url.pathname.endsWith('/attachments')) edit();
    };
    const file = fixtureFile(t, 'moderate.pdf', Buffer.alloc(2_000_000, 0x38));
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, [file]);
    const result = await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code);
    assert.equal(result.state, 'failed');
    assert.equal(api.sent.length, 0);
    assert.equal(api.host.count(({ url }) => url.pathname.endsWith('/send')), field === 'between send attempts' ? 1 : 0);
    assert.equal(api.host.count(({ method }) => method === 'DELETE'), 0);
    assert.equal(api.messages.has(api.drafts[0]!.id), true);
  });
}

for (const [size, way] of [[2_999_999, 'inline'], [3_000_000, 'session']] as const) {
  test(`WGRAPH-02 a ${size}-byte file uses ${way} on the multi-request path`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    const bytes = Buffer.alloc(size, 0x31);
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, [fixtureFile(t, 'threshold.pdf', bytes)]);
    const result = await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code);
    assert.equal(result.state, 'done');
    assert.deepEqual(r.api.sent[0]?.content?.attachments.map((file) => [file.way, file.bytes.length, digest(file.bytes)]), [[way, size, digest(bytes)]]);
  });
}

for (const [size, reportedThreshold, used] of [[2_999_999, 2_999_999, 'session'], [3_000_000, 3_000_001, 'inline']] as const) {
  test(`WGRAPH-02 a certain size refusal switches to ${used} exactly once`, bounded, async (t) => {
    const r = await vendorMail(t, 'outlook');
    assert.ok(r.api instanceof FakeGraph);
    r.api.sessionMinBytes = reportedThreshold;
    const bytes = Buffer.alloc(size, 0x47);
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook' }, [fixtureFile(t, 'boundary.pdf', bytes)]);
    assert.equal((await r.services.approvals.approve(r.services.drafts.send(draft.id).approvalId, code)).state, 'done');
    assert.equal(r.api.host.count(({ method, url }) => method === 'POST' && url.pathname.endsWith('/attachments')), 1);
    assert.equal(r.api.host.count(({ method, url }) => method === 'POST' && url.pathname.endsWith('/createUploadSession')), 1);
    assert.deepEqual(r.api.sent[0]?.content?.attachments.map(({ way, bytes }) => [way, digest(bytes)]), [[used, digest(bytes)]]);
    assert.equal(r.api.sent.length, 1);
  });
}
