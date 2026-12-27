import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { LIMITS } from '../../src/domain/contracts/limits.ts';
import type { AttachedFile } from '../../src/domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import type { MailWriter, MessageDispatch, OutgoingMessage } from '../../src/domain/ports.ts';
import { Secret } from '../../src/domain/secret.ts';
import { createGraphWriter } from '../../src/providers/graph/writer.ts';
import { FakeGraph } from '../support/fake-graph.ts';
import { FakeClock, messageDispatch } from '../support/fakes.ts';
import { FakeOAuth } from '../support/fake-oauth.ts';
import { VendorNet, type VendorRequest } from '../support/vendor-net.ts';

const OUTLOOK = 'https://outlook.office.com';

async function graph(t: TestContext) {
  const clock = new FakeClock();
  const net = new VendorNet(t, clock);
  const oauth = await FakeOAuth.start(net, 'outlook', clock);
  const api = await FakeGraph.start(net, oauth, clock);
  const { access_token } = oauth.issue(api.address, undefined, 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send');
  const tokens = { get: async () => new Secret(access_token), replace: async () => new Secret(access_token) };
  const stop = new AbortController();
  const writer = createGraphWriter({ http: net.transport, clock, tokens, signal: stop.signal, timeoutMs: 1_000 }, 'gated_send');
  /** Everything that changes something, with the checks before it. */
  const log: string[] = [];
  const note = (request: VendorRequest) => {
    if (request.method !== 'GET') log.push(`${request.method} ${request.url.pathname.replace(/^\/v1\.0\/me\//, '').replace(/^messages\/[^/]+/, 'messages/ID').replace(/^\/api\/.*/, 'piece')}`);
  };
  api.host.intercept = (request) => { note(request); return undefined; };
  for (const host of api.uploads.values()) host.intercept = (request) => { note(request); return undefined; };
  const checks = { prepare: () => {}, release: () => {} };
  const dispatch = messageDispatch(() => { log.push('!'); }, { prepare: () => { log.push('?'); checks.prepare(); }, release: () => { log.push('release'); checks.release(); } });
  const run = async (use: (writer: MailWriter, dispatch: MessageDispatch) => Promise<unknown>): Promise<unknown> => {
    log.length = 0;
    try { await use(writer, dispatch); return 'done'; } catch (error) { return error instanceof MailtrixError ? error.code : error; }
  };
  return { api, net, log, run, note, checks, stop };
}

const CREATE = 'POST messages', INLINE = 'POST messages/ID/attachments', SESSION = 'POST messages/ID/attachments/createUploadSession', PIECE = 'PUT piece', SEND = 'POST messages/ID/send', DELETE = 'DELETE messages/ID';
const mime = Buffer.from('From: user@outlook.test\r\nTo: b@x.test\r\nCc: c@x.test\r\nSubject: files\r\nMessage-ID: <m@x.test>\r\n\r\nhi\r\n');
function message(...sizes: number[]): OutgoingMessage {
  const files = sizes.map((size, index) => ({ file: { filename: `file-${index}.bin`, mime_type: 'application/octet-stream', size } as AttachedFile, bytes: Buffer.alloc(size, index + 1) }));
  return { mime: Buffer.concat([mime, ...files.map(({ bytes }) => bytes)]), parts: { mime, to: ['B@x.test'], cc: ['c@x.test'], files }, subject: 'files', from: 'User@outlook.test', recipients: ['b@x.test', 'c@x.test'], thread: null, folder: null, sentCopy: 'provider' };
}
/** Small, but too large together. */
const small = message(1_200_000, 1_200_000);
const large = message(LIMITS.graphInlineMaxBytes);

test('files go in one request or in pieces, each after a check, and only the last request is dispatched', async (t) => {
  const { api, log, run } = await graph(t);
  const mail = message(LIMITS.graphInlineMaxBytes - 1, LIMITS.graphInlineMaxBytes, 2 * LIMITS.graphUploadPieceBytes + 1);
  assert.equal(await run((w, d) => w.send(mail, d)), 'done');
  assert.deepEqual(log, ['?', CREATE, '?', INLINE, '?', SESSION, '?', PIECE, '?', SESSION, '?', PIECE, '?', PIECE, '?', PIECE, '!', SEND]);
  assert.deepEqual(api.sent[0]!.content!.attachments.map(({ name, way }) => [name, way]), [['file-0.bin', 'inline'], ['file-1.bin', 'session'], ['file-2.bin', 'session']]);
  assert.ok(api.sent[0]!.content!.attachments.every(({ bytes }, index) => bytes.equals(mail.parts.files[index]!.bytes)));
  const pieces = api.uploads.get(OUTLOOK)!.requests;
  assert.ok(pieces.length === 4 && pieces.every(({ headers }) => headers.authorization === undefined));
  assert.equal(await run((w, d) => w.saveDraft(small, d)), 'done');
  assert.deepEqual(log, ['!', CREATE, '!', INLINE, '!', INLINE], 'a saved draft may exist from its first request on');
});

test('the limit is that of the encoded body', async (t) => {
  const { log, run } = await graph(t);
  const sized = (size: number) => ({ ...message(), mime: Buffer.concat([mime, Buffer.alloc(size - mime.length, 'x')]) });
  await run((w, d) => w.send(sized(LIMITS.graphInlineMaxBytes / 4 * 3), d));
  assert.deepEqual(log, ['!', 'POST sendMail']);
  await run((w, d) => w.send(sized(LIMITS.graphInlineMaxBytes / 4 * 3 + 1), d));
  assert.deepEqual(log, ['?', CREATE, '!', SEND]);
});

test('a size that is refused for certain is tried once in the other way', async (t) => {
  const { api, log, run, note } = await graph(t);
  api.sessionMinBytes = 1_000_000;
  assert.equal(await run((w, d) => w.send(small, d)), 'done');
  assert.deepEqual(log, ['?', CREATE, '?', INLINE, '?', SESSION, '?', PIECE, '?', INLINE, '?', SESSION, '?', PIECE, '!', SEND]);
  api.sessionMinBytes = LIMITS.graphInlineMaxBytes + 1;
  assert.equal(await run((w, d) => w.send(large, d)), 'done');
  assert.deepEqual(log, ['?', CREATE, '?', SESSION, '?', INLINE, '!', SEND]);
  api.host.intercept = (request) => { note(request); return request.method === 'POST' && /attachments/.test(request.url.pathname) ? { status: 413 } : undefined; };
  assert.equal(await run((w, d) => w.send(large, d)), 'message_too_large');
  assert.deepEqual(log, ['?', CREATE, '?', SESSION, '?', INLINE, 'release', 'release', DELETE]);
});

test('a draft that somebody has changed is neither sent nor deleted', async (t) => {
  const changes: [string, (api: FakeGraph, id: string) => void][] = [
    ['subject', (api, id) => api.edit(id, (c) => { c.subject = 'other'; })],
    ['body', (api, id) => api.edit(id, (c) => { c.body.content += ' '; })],
    ['recipient', (api, id) => api.edit(id, (c) => { c.bccRecipients.push({ emailAddress: { name: 'x', address: 'x@evil.test' } }); })],
    ['field of a recipient', (api, id) => api.edit(id, (c) => { c.bccRecipients.push(c.ccRecipients.pop()!); })],
    ['sender', (api, id) => api.edit(id, (c) => { c.sender.emailAddress.address = 'other@outlook.test'; })],
    ['from', (api, id) => api.edit(id, (c) => { c.from.emailAddress.address = 'other@outlook.test'; })],
    ['one file more', (api, id) => api.edit(id, (c) => { c.attachments.push({ ...c.attachments[0]!, id: 'x' }); })],
    ['another file of the same name', (api, id) => api.edit(id, (c) => { c.attachments[0]!.id = 'x'; })],
    ['another name', (api, id) => api.edit(id, (c) => { c.attachments[0]!.name = 'x'; })],
    ['one file less', (api, id) => api.edit(id, (c) => { c.attachments.pop(); })],
    ['sent', (api, id) => { api.messages.get(id)!.isDraft = false; }],
    ['gone', (api, id) => api.remove(id)],
  ];
  const { api, log, run } = await graph(t);
  api.attachmentPageSize = 1;
  for (const [name, change] of changes) {
    let added = 0;
    api.host.after = ({ url, method }) => {
      if (method === 'POST' && url.pathname.endsWith('/attachments') && (added += 1) === 2) change(api, api.drafts.at(-1)!.id);
      return undefined;
    };
    assert.equal(await run((w, d) => w.send(small, d)), 'conflict', name);
    assert.deepEqual(log, ['?', CREATE, '?', INLINE, '?', INLINE], name);
    assert.equal(api.messages.has(api.drafts.at(-1)!.id), name !== 'gone', name);
  }
  // Already the answer to the first request had them like that.
  api.host.after = () => undefined;
  assert.equal(await run((w, d) => w.send({ ...small, parts: { ...small.parts, to: ['c@x.test'], cc: ['b@x.test'] } }, d)), 'conflict', 'approved in other fields');
  // One id for two files would hide a third.
  const twins = { ...small, parts: { ...small.parts, files: small.parts.files.map((one) => ({ ...one, file: { ...one.file, filename: 'same.bin' } })) } };
  api.host.after = ({ url, method }) => {
    if (method !== 'POST' || !url.pathname.endsWith('/attachments')) return undefined;
    api.edit(api.drafts.at(-1)!.id, (c) => { c.attachments.forEach((file, index) => { file.id = index === 0 ? 'twice' : 'theirs'; }); });
    return { status: 201, json: { id: 'twice' } };
  };
  assert.equal(await run((w, d) => w.send(twins, d)), 'protocol_error', 'one id for two files');
  assert.deepEqual([log.includes(SEND), log.includes(DELETE)], [false, false]);
  const both = api.host.after;
  for (const listed of ['twice', 'theirs']) {
    api.host.after = async (request, answer) => {
      const changed = await both(request, answer);
      if (changed) api.edit(api.drafts.at(-1)!.id, (c) => { if (c.attachments[1]) c.attachments[1].id = listed; });
      return changed;
    };
    assert.equal(await run((w, d) => w.send(twins, d)), 'protocol_error', listed);
    assert.equal(await run((w, d) => w.saveDraft(twins, d)), 'outcome_unknown', listed);
    assert.deepEqual([log.includes(DELETE), api.messages.has(api.drafts.at(-1)!.id)], [false, true], listed);
  }
  // An entry without an address is one more than was approved.
  api.host.after = ({ url, method }) => { if (method === 'POST' && url.pathname.endsWith('/attachments')) api.edit(api.drafts.at(-1)!.id, (c) => { c.ccRecipients = [{ emailAddress: { name: 'x', address: '' } }]; }); return undefined; };
  assert.equal(await run((w, d) => w.send({ ...small, parts: { ...small.parts, mime: Buffer.from(mime.toString().replace(/Cc: .*\r\n/, '')), cc: [] } }, d)), 'conflict', 'no address');
  assert.equal(log.includes(SEND), false);
  assert.equal(api.sent.length, 0);
});

test('the comparison is repeated before a second try with a new token', async (t) => {
  const { api, log, run, note } = await graph(t);
  let refused = 0;
  api.host.intercept = (request) => {
    note(request);
    if (!request.url.pathname.endsWith('/send') || (refused += 1) > 1) return undefined;
    api.edit(api.drafts.at(-1)!.id, (c) => { c.subject = 'other'; });
    return { status: 401 };
  };
  assert.equal(await run((w, d) => w.send(small, d)), 'conflict');
  assert.deepEqual(log.slice(-2), ['!', SEND]);
  assert.equal(api.sent.length, 0);
});

test('a failure before the last request removes the draft, if it is as it was and the account still allows it', async (t) => {
  const { api, log, run, note, checks } = await graph(t);
  const failAt = (path: RegExp, answer: 'drop' | { status: number }) => { api.host.intercept = (request) => { note(request); return request.method === 'POST' && path.test(request.url.pathname) ? answer : undefined; }; };
  const isLeft = () => api.messages.has(api.drafts.at(-1)!.id);

  failAt(/attachments$/, 'drop');
  assert.equal(await run((w, d) => w.send(small, d)), 'network_error', 'an unclear answer has sent nothing');
  assert.deepEqual([log.slice(-2), isLeft()], [['release', DELETE], false]);
  assert.equal(await run((w, d) => w.saveDraft(small, d)), 'network_error', 'gone for certain, so it can be made again');
  assert.equal(isLeft(), false);

  checks.release = () => { throw new MailtrixError('write_not_allowed'); };
  assert.equal(await run((w, d) => w.send(small, d)), 'network_error');
  assert.deepEqual([log.at(-1), isLeft()], ['release', true]);
  assert.equal(await run((w, d) => w.saveDraft(small, d)), 'outcome_unknown', 'an incomplete draft is left');
  checks.release = () => {};

  // The file arrived, only the answer is lost: the writer cannot know that the file is its own.
  api.host.intercept = (request) => { note(request); return undefined; };
  api.host.after = ({ method, url }) => (method === 'POST' && url.pathname.endsWith('/attachments') ? 'cut' : undefined);
  assert.equal(await run((w, d) => w.send(small, d)), 'network_error');
  assert.deepEqual([log.includes(DELETE), isLeft()], [false, true]);
  assert.equal(await run((w, d) => w.saveDraft(small, d)), 'outcome_unknown', 'a draft that is left is not made twice');
  api.host.after = () => undefined;

  failAt(/\/send$/, { status: 429 });
  assert.equal(await run((w, d) => w.send(small, d)), 'rate_limited');
  assert.equal(isLeft(), false);
  failAt(/\/send$/, 'drop');
  assert.equal(await run((w, d) => w.send(small, d)), 'outcome_unknown');
  assert.deepEqual([log.at(-1), isLeft()], [SEND, true], 'it may have been sent');

  // A file with the name of the failed one is from the user, whether the failure was certain or not.
  for (const [mail, path, answer, code] of [[small, '/attachments', { status: 400 }, 'protocol_error'], [large, '/createUploadSession', 'drop', 'network_error'], [small, '/attachments', 'drop', 'network_error']] as const) {
    api.host.intercept = (request) => {
      note(request);
      if (request.method !== 'POST' || !request.url.pathname.endsWith(path)) return undefined;
      api.edit(api.drafts.at(-1)!.id, (c) => { c.attachments.push({ id: 'theirs', name: 'file-0.bin', contentType: 'text/plain', bytes: Buffer.from('x'), way: 'inline' }); });
      return answer;
    };
    assert.equal(await run((w, d) => w.send(mail, d)), code);
    assert.deepEqual([log.includes(DELETE), isLeft()], [false, true], path);
  }

  let prepared = 0;
  failAt(/never/, 'drop');
  checks.prepare = () => { if ((prepared += 1) === 2) throw new MailtrixError('approval_invalid'); };
  assert.equal(await run((w, d) => w.send(small, d)), 'approval_invalid');
  assert.deepEqual([log, isLeft()], [['?', CREATE, '?', 'release', 'release', DELETE], false]);
  assert.equal(api.sent.length, 0);
});

test('after the operation was stopped the draft is still removed, within its own short time', async (t) => {
  const { api, log, run, note, stop } = await graph(t);
  api.host.intercept = (request) => { note(request); if (!request.url.pathname.endsWith('/attachments') || request.method === 'GET') return undefined; stop.abort(); return 'hang'; };
  const start = performance.now();
  assert.equal(await run((w, d) => w.send(small, d)), 'timeout');
  assert.ok(performance.now() - start < 1_500);
  assert.deepEqual([log.slice(-2), api.messages.has(api.drafts[0]!.id)], [['release', DELETE], false]);
});

test('the address for the pieces is used only at Microsoft and never shows up in an error', async (t) => {
  const { api, run, net } = await graph(t);
  api.uploadOrigin = 'https://evil.test';
  assert.equal(await run((w, d) => w.send(large, d)), 'protocol_error');
  assert.ok(net.sent.every(({ url }) => !url.includes('evil.test')));
  api.uploadOrigin = 'https://outlook.office365.com';
  assert.equal(await run((w, d) => w.send(large, d)), 'done');
  api.uploadOrigin = OUTLOOK;
  for (const [answer, code] of [[{ status: 401 }, 'protocol_error'], [{ status: 500 }, 'network_error'], ['drop', 'network_error'], [{ status: 413 }, 'message_too_large'], [{ status: 200, json: {} }, 'protocol_error']] as const) {
    api.uploads.get(OUTLOOK)!.intercept = () => answer;
    let shown = '';
    await run(async (w, d) => { try { await w.send(large, d); } catch (error) { shown = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`; throw error; } });
    assert.ok(shown.includes(code) || code !== 'network_error');
    assert.doesNotMatch(shown, /secret-|authtoken|AttachmentSessions/);
    assert.equal(await run((w, d) => w.send(large, d)), code);
  }
});
