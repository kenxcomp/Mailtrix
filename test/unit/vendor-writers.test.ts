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

type Use = (w: MailWriter, d: () => Promise<void>) => Promise<unknown>;

test('Gmail: what each action does to mail that was moved since the decision, or was not', async (t) => {
  let labels: string[] = [];
  const f = await vendor(t, 'gmail', {
    'GET messages/m1': () => ({ json: { id: 'm1', labelIds: labels } }), 'GET labels': { json: { labels: [{ id: 'L1', name: 'Later', type: 'user' }] } }, 'POST messages/m1/modify': { json: {} }, 'POST messages/m1/trash': { json: {} },
  });
  const all = { label: 'done', archive: 'done', quarantine: 'done', trash: 'done' };
  const none = { label: 'gone', archive: 'gone', quarantine: 'gone', trash: 'gone' };
  // Outside the inbox is where an archive would bring it.
  const outside = { ...none, archive: 'already_done' };
  const cases: [string, boolean | null, string[], string[], typeof all][] = [
    ['unchanged', true, ['INBOX'], ['INBOX'], all],
    ['unchanged outside the inbox', false, ['Work', 'Other'], ['Work', 'Other'], { ...all, archive: 'already_done' }],
    ['only labels changed', true, ['INBOX', 'Work'], ['INBOX', 'Else'], all],
    ['one label left outside the inbox', false, ['Work', 'Other'], ['Work', 'L1'], { ...all, label: 'already_done', archive: 'already_done' }],
    ['no label left outside the inbox', false, ['Work', 'Other'], ['Else'], outside],
    ['left the inbox', true, ['INBOX', 'Work'], ['Work'], outside],
    ['left the inbox and has the label that was asked for', true, ['INBOX', 'Work'], ['Work', 'L1'], outside],
    ['entered the inbox', false, ['Work'], ['INBOX', 'Work'], none],
    ['inbox unknown, in it now', null, ['Work'], ['INBOX', 'Work'], all],
    ['inbox unknown, no label left', null, ['Work'], ['Else'], outside],
    // Trash and spam keep the labels of the user, but the message is in no mailbox any more.
    ['spam', true, ['INBOX', 'Work'], ['Work', 'SPAM'], { ...none, quarantine: 'already_done' }],
    ['spam and the inbox', true, ['INBOX'], ['INBOX', 'SPAM'], none],
    ['trash', false, ['Work'], ['Work', 'TRASH'], { ...none, trash: 'already_done' }],
  ];
  for (const [name, inbox, places, now, expected] of cases) {
    labels = now;
    const mail = { provider: 'gmail' as const, id: 'm1', places, inbox };
    const uses: Record<keyof typeof all, Use> = { label: (w, d) => w.applyLabel(mail, 'Later', d), archive: (w, d) => w.archive(mail, d), quarantine: (w, d) => w.quarantine(mail, d), trash: (w, d) => w.trash(mail, d) };
    for (const [action, use] of Object.entries(uses)) {
      const result = expected[action as keyof typeof all];
      assert.deepEqual([await f.run(use), f.log.filter((line) => line !== '!').length], [result, result === 'done' ? 1 : 0], `${name}: ${action}`);
    }
  }
});

test('Graph: what each action does to mail that was moved since the decision, or was not', async (t) => {
  let folder = '';
  let categories = ['Old'];
  const f = await vendor(t, 'outlook', {
    'GET messages/m1': () => ({ json: { id: 'm1', parentFolderId: folder, categories, '@odata.etag': 'W/"1"' } }), 'PATCH messages/m1': { json: {} },
    'GET mailFolders/archive': { json: { id: 'arch' } }, 'GET mailFolders/junkemail': { json: { id: 'junk' } }, 'GET mailFolders/deleteditems': { json: { id: 'bin' } },
    'POST messages/m1/move': { status: 201, json: {} }, 'POST messages/m1/permanentDelete': { status: 204 },
  });
  const mail = target('outlook');
  const uses: Record<string, Use> = {
    label: (w, d) => w.applyLabel(mail, 'Later', d), archive: (w, d) => w.archive(mail, d), quarantine: (w, d) => w.quarantine(mail, d), trash: (w, d) => w.trash(mail, d), erase: (w, d) => w.erase(mail, d),
  };
  const all = { label: 'done', archive: 'done', quarantine: 'done', trash: 'done', erase: 'done' };
  const none = { label: 'gone', archive: 'gone', quarantine: 'gone', trash: 'gone', erase: 'gone' };
  const cases: [string, string, string[], typeof all][] = [
    ['unchanged', 'in', ['Old'], all], ['only categories changed', 'in', ['New', 'later'], { ...all, label: 'already_done' }],
    ['left the inbox', 'elsewhere', ['Old'], none], ['left the inbox and has the category that was asked for', 'elsewhere', ['later'], none],
    ['archived', 'arch', ['Old'], { ...none, archive: 'already_done' }], ['spam', 'junk', ['Old'], { ...none, quarantine: 'already_done' }], ['trash', 'bin', ['Old'], { ...none, trash: 'already_done' }],
  ];
  for (const [name, now, has, expected] of cases) {
    [folder, categories] = [now, has];
    for (const [action, use] of Object.entries(uses)) {
      f.host.requests.length = 0;
      const result = expected[action as keyof typeof all];
      assert.deepEqual([await f.run(use), f.log.filter((line) => line !== '!').length], [result, result === 'done' ? 1 : 0], `${name}: ${action}`);
      assert.equal(f.host.requests.filter(({ method, url }) => method === 'GET' && url.pathname.endsWith('/messages/m1')).length, 1, 'one read');
    }
  }
  [folder, categories] = ['in', ['Old']];
  f.answers['PATCH messages/m1'] = () => { folder = 'elsewhere'; return { status: 412 }; };
  assert.deepEqual([await f.run(uses['label']!), f.log.length], ['gone', 2], 'moved between the two reads');
});
