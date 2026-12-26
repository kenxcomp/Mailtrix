import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { WritePolicy } from '../../src/domain/contracts/writes.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { AccessTokens, MailWriter } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import type { ApiDeps } from '../../src/providers/api-client.ts';
import { createGmailWriter } from '../../src/providers/gmail/writer.ts';
import { createGraphWriter } from '../../src/providers/graph/writer.ts';
import { VendorHost, VendorNet, type VendorReply, type VendorRequest } from '../support/vendor-net.ts';
import { FakeClock } from '../support/fakes.ts';

type Answers = Record<string, VendorReply | ((request: VendorRequest) => VendorReply)>;

/** A vendor that answers by method and path, and a writer on it. `log` has the changing requests in order, with each dispatch as `!`. */
async function vendor(t: TestContext, provider: 'gmail' | 'outlook', answers: Answers, policy: WritePolicy = 'gated_send') {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const log: string[] = [];
  const root = provider === 'gmail' ? '/gmail/v1/users/me/' : '/v1.0/me/';
  const host: VendorHost = await net.host(provider === 'gmail' ? 'https://gmail.googleapis.com' : 'https://graph.microsoft.com', (request) => {
    const key = `${request.method} ${request.url.pathname.replace(root, '')}`;
    if (request.method !== 'GET') log.push(`${key} ${request.headers.authorization?.slice(-1)} ${request.body}`);
    const answer = answers[key] ?? { status: 404, json: { error: { code: 'ErrorItemNotFound' } } };
    return typeof answer === 'function' ? answer(request) : answer;
  });
  let token = 1;
  const tokens: AccessTokens = { get: async () => new Secret(`token-${token}`), replace: async () => new Secret(`token-${token += 1}`) };
  const deps: ApiDeps = { http: net.transport, clock, tokens, signal: new AbortController().signal, timeoutMs: 200 };
  const writer = provider === 'gmail' ? createGmailWriter(deps, policy) : createGraphWriter(deps, policy);
  const run = async <T>(use: (w: MailWriter, dispatch: () => Promise<void>) => Promise<T>): Promise<T | string> => {
    log.length = 0;
    try { return await use(writer, async () => { log.push('!'); }); } catch (error) { return error instanceof MailtrixError ? error.code : String(error); }
  };
  return { host, log, run, answers, net };
}
const target = (provider: 'gmail' | 'outlook') => (provider === 'gmail' ? { provider, id: 'm1', places: ['INBOX'], inbox: true } : { provider, id: 'm1', places: ['in'] });
const outgoing = { mime: Buffer.from('Subject: x\r\n\r\nhi\r\n'), from: 'a@x.test', recipients: ['b@x.test'], thread: 't1', folder: null, sentCopy: 'provider' as const };

test('Gmail: one exact request for each action, none for what is as wanted already', async (t) => {
  let labels = ['INBOX'];
  const ok = { json: {} };
  const f = await vendor(t, 'gmail', {
    'GET messages/m1': () => ({ json: { id: 'm1', labelIds: labels } }), 'GET labels': { json: { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_1', name: 'Later', type: 'user' }] } },
    'POST messages/m1/modify': ok, 'POST messages/m1/trash': ok, 'POST messages/send': ok, 'POST drafts': ok,
  });
  const mail = target('gmail');
  const cases: [(w: MailWriter, d: () => Promise<void>) => Promise<unknown>, string][] = [
    [(w, d) => w.applyLabel(mail, 'Later', d), 'POST messages/m1/modify 1 {"addLabelIds":["Label_1"]}'],
    [(w, d) => w.archive(mail, d), 'POST messages/m1/modify 1 {"removeLabelIds":["INBOX"]}'],
    [(w, d) => w.quarantine(mail, d), 'POST messages/m1/modify 1 {"addLabelIds":["SPAM"],"removeLabelIds":["INBOX"]}'],
    [(w, d) => w.trash(mail, d), 'POST messages/m1/trash 1 {}'],
    [(w, d) => w.saveDraft(outgoing, d), `POST drafts 1 {"message":{"raw":"${outgoing.mime.toString('base64url')}","threadId":"t1"}}`],
    [(w, d) => w.send(outgoing, d), `POST messages/send 1 {"raw":"${outgoing.mime.toString('base64url')}","threadId":"t1"}`],
  ];
  for (const [use, request] of cases) { await f.run(use); assert.deepEqual(f.log, ['!', request]); }
  assert.deepEqual([await f.run((w, d) => w.applyLabel(mail, 'INBOX', d)), await f.run((w, d) => w.applyLabel(mail, 'later', d)), await f.run((w, d) => w.erase(mail, d)), f.log], ['invalid_input', 'not_found', 'unsupported', []]);
  labels = ['SPAM'];
  assert.deepEqual([await f.run((w, d) => w.archive(mail, d)), await f.run((w, d) => w.quarantine(mail, d)), await f.run((w, d) => w.archive({ ...mail, id: 'm2' }, d)), f.log], ['gone', 'already_done', 'gone', []]);
});

test('only a complete answer on the list, or a request that never left, is certain', async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    const path = provider === 'gmail' ? 'POST messages/send' : 'POST sendMail';
    const f = await vendor(t, provider, {});
    const send = () => f.run((w, d) => w.send(outgoing, d));
    const cases: [VendorReply, string][] = [
      [{ status: 400 }, 'protocol_error'], [{ status: 403, json: { error: { code: 'x', status: 'x' } } }, 'auth_failed'], [{ status: 429, headers: { 'retry-after': '5' } }, 'rate_limited'],
      [{ status: 408 }, 'outcome_unknown'], [{ status: 500 }, 'outcome_unknown'], [{ status: 503 }, 'outcome_unknown'], [{ status: 302, headers: { location: 'https://evil.test/' } }, 'outcome_unknown'],
      ['drop', 'outcome_unknown'], ['cut', 'outcome_unknown'], ['hang', 'outcome_unknown'],
    ];
    for (const [answer, expected] of cases) {
      f.answers[path] = answer;
      assert.equal(await send(), expected, `${provider} ${JSON.stringify(answer)}`);
      assert.equal(f.log.length, 2, 'one dispatch and one request');
    }
    f.net.offline.add(f.host.origin);
    assert.equal(await send(), 'network_error');
    f.net.offline.clear();
    f.answers[path] = ({ headers }) => ({ status: headers.authorization === 'Bearer token-1' ? 401 : 202 });
    assert.deepEqual(await send(), { refusedRecipients: [], sentCopy: 'provider' });
    assert.deepEqual(f.log.map((line) => line.split(' ').slice(0, 3).join(' ')), ['!', `${path} 1`, '!', `${path} 2`], 'dispatched again before the repetition');
    f.answers[path] = { status: 401 };
    assert.deepEqual([await send(), f.log.length], ['auth_failed', 4]);
  }
  const low = await vendor(t, 'outlook', {}, 'drafts_only');
  assert.deepEqual([await low.run((w, d) => w.send(outgoing, d)), low.log], ['write_not_allowed', []]);
});

test('Graph: categories are kept, a concurrent change is read once more, and a folder that is missing is known before the move', async (t) => {
  let version = 1;
  const f = await vendor(t, 'outlook', {
    'GET messages/m1': () => ({ json: { id: 'm1', parentFolderId: 'in', categories: [`c${version}`], '@odata.etag': `W/"${version}"` } }),
    'PATCH messages/m1': ({ headers }) => { if (headers['if-match'] === 'W/"2"') return { json: {} }; version += 1; return { status: 412 }; },
    'GET mailFolders/junkemail': { json: { id: 'junk' } }, 'GET mailFolders/deleteditems': { json: { id: 'in' } }, 'POST messages/m1/move': { status: 201, json: {} }, 'POST messages/m1/permanentDelete': { status: 204 },
  });
  const mail = target('outlook');
  assert.equal(await f.run((w, d) => w.applyLabel(mail, 'Later', d)), 'done');
  assert.deepEqual(f.log, ['!', 'PATCH messages/m1 1 {"categories":["c1","Later"]}', '!', 'PATCH messages/m1 1 {"categories":["c2","Later"]}']);
  version = 5;
  assert.deepEqual([await f.run((w, d) => w.applyLabel(mail, 'Later', d)), f.log.length, await f.run((w, d) => w.applyLabel(mail, 'C7', d))], ['conflict', 4, 'already_done']);
  assert.deepEqual([await f.run((w, d) => w.quarantine(mail, d)), f.log], ['done', ['!', 'POST messages/m1/move 1 {"destinationId":"junkemail"}']]);
  assert.deepEqual([await f.run((w, d) => w.erase(mail, d)), f.log], ['done', ['!', 'POST messages/m1/permanentDelete 1 ']]);
  assert.deepEqual([await f.run((w, d) => w.trash(mail, d)), await f.run((w, d) => w.archive(mail, d)), await f.run((w, d) => w.archive({ ...mail, id: 'm2' }, d)), f.log], ['already_done', 'mailbox_missing', 'gone', []]);
  assert.ok(f.host.requests.every(({ headers }) => String(headers.prefer).includes('ImmutableId')));
});

test('mail that has left every place of the decision is gone for each action, unless it went where the action would move it', async (t) => {
  let labels: string[] = [];
  const gmail = await vendor(t, 'gmail', { 'GET messages/m1': () => ({ json: { id: 'm1', labelIds: labels } }), 'GET labels': { json: { labels: [{ id: 'L1', name: 'Later', type: 'user' }] } } });
  const mail = { provider: 'gmail' as const, id: 'm1', places: ['INBOX', 'Work'], inbox: true };
  const all = async () => [await gmail.run((w, d) => w.applyLabel(mail, 'Later', d)), await gmail.run((w, d) => w.archive(mail, d)), await gmail.run((w, d) => w.quarantine(mail, d)), await gmail.run((w, d) => w.trash(mail, d)), gmail.log.length];
  labels = ['Other'];
  assert.deepEqual(await all(), ['gone', 'already_done', 'gone', 'gone', 0]);
  // Trash and spam keep the user's labels, but the message is in no mailbox any more.
  labels = ['Work', 'TRASH'];
  assert.deepEqual(await all(), ['gone', 'gone', 'gone', 'already_done', 0]);
  labels = ['Work', 'SPAM'];
  assert.deepEqual(await all(), ['gone', 'gone', 'already_done', 'gone', 0]);
  labels = ['INBOX', 'SPAM'];
  assert.equal(await gmail.run((w, d) => w.archive(mail, d)), 'gone');

  let folder = 'elsewhere';
  const graph = await vendor(t, 'outlook', {
    'GET messages/m1': () => ({ json: { id: 'm1', parentFolderId: folder, categories: ['Old'], '@odata.etag': 'W/"1"' } }), 'PATCH messages/m1': () => { folder = 'elsewhere'; return { status: 412 }; },
    'GET mailFolders/archive': { json: { id: 'arch' } }, 'GET mailFolders/junkemail': { json: { id: 'junk' } }, 'GET mailFolders/deleteditems': { json: { id: 'bin' } },
  });
  const item = target('outlook');
  const uses: ((w: MailWriter, d: () => Promise<void>) => Promise<unknown>)[] = [
    (w, d) => w.applyLabel(item, 'Later', d), (w, d) => w.archive(item, d), (w, d) => w.quarantine(item, d), (w, d) => w.trash(item, d), (w, d) => w.erase(item, d),
  ];
  for (const use of uses) {
    graph.host.requests.length = 0;
    assert.deepEqual([await graph.run(use), graph.log], ['gone', []]);
    assert.equal(graph.host.requests.filter(({ url }) => url.pathname.endsWith('/messages/m1')).length, 1, 'one read');
  }
  assert.equal(await graph.run((w, d) => w.applyLabel(item, 'old', d)), 'gone', 'it has the label, but it was moved');
  folder = 'in';
  assert.equal(await graph.run((w, d) => w.applyLabel(item, 'old', d)), 'already_done');
  assert.deepEqual([await graph.run(uses[0]!), graph.log.length], ['gone', 2], 'moved between the two reads');
});

test('Gmail: a label of the user is not the inbox, so mail that went out of it or into it meanwhile is left alone', async (t) => {
  let labels: string[] = [];
  const f = await vendor(t, 'gmail', {
    'GET messages/m1': () => ({ json: { id: 'm1', labelIds: labels } }), 'GET labels': { json: { labels: [{ id: 'L1', name: 'Later', type: 'user' }] } }, 'POST messages/m1/modify': { json: {} }, 'POST messages/m1/trash': { json: {} },
  });
  const all = async (inbox: boolean | null, ...places: string[]) => {
    const mail = { provider: 'gmail' as const, id: 'm1', places, inbox };
    const uses: ((w: MailWriter, d: () => Promise<void>) => Promise<unknown>)[] = [(w, d) => w.applyLabel(mail, 'Later', d), (w, d) => w.archive(mail, d), (w, d) => w.quarantine(mail, d), (w, d) => w.trash(mail, d)];
    const results: unknown[] = [];
    for (const use of uses) { const result = await f.run(use); assert.equal(f.log.length, result === 'done' ? 2 : 0); results.push(result); }
    return results;
  };
  labels = ['Work'];
  assert.deepEqual(await all(true, 'INBOX', 'Work'), ['gone', 'already_done', 'gone', 'gone']);
  // It has the label that was asked for, but it is not where the user saw it.
  labels = ['Work', 'L1'];
  assert.deepEqual(await all(true, 'INBOX', 'Work'), ['gone', 'already_done', 'gone', 'gone']);
  labels = ['INBOX'];
  assert.deepEqual(await all(true, 'INBOX', 'Work'), ['done', 'done', 'done', 'done']);
  // Outside the inbox at the decision, one of the labels of then is enough, as long as the mail did not come back.
  labels = ['Work', 'L1'];
  assert.deepEqual(await all(false, 'Work', 'Other'), ['already_done', 'already_done', 'done', 'done']);
  labels = ['Else'];
  assert.deepEqual(await all(false, 'Work', 'Other'), ['gone', 'already_done', 'gone', 'gone']);
  labels = ['INBOX', 'Work'];
  assert.deepEqual(await all(false, 'Work'), ['gone', 'gone', 'gone', 'gone']);
  // Nobody knew, as when the inbox is not synced.
  assert.deepEqual(await all(null, 'Work'), ['done', 'done', 'done', 'done']);
});
