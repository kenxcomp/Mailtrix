import assert from 'node:assert/strict';
import test from 'node:test';
import type { HttpRequest } from '../../src/domain/ports.ts';
import { MailtrixError } from '../../src/domain/errors.ts';
import { Secret } from '../../src/domain/secret.ts';
import { GRAPH } from '../../src/providers/graph/errors.ts';
import { createWriteClient, type WriteRequest } from '../../src/providers/write-client.ts';
import { FakeClock } from '../support/fakes.ts';

const API = 'https://graph.microsoft.com/v1.0/me/messages';
const requests: WriteRequest[] = [
  { method: 'POST', url: `${API}/a%2Bb/attachments`, body: '{}' }, { method: 'POST', url: `${API}/a%2Bb/attachments/createUploadSession`, body: '{}' },
  { method: 'POST', url: `${API}/a%2Bb/send`, body: '' }, { method: 'DELETE', url: `${API}/a%2Bb` },
];

function client(own: ReadonlySet<string>, policy: 'read_only' | 'drafts_only' | 'gated_send' = 'gated_send', answer: () => number = () => 204) {
  const sent: HttpRequest[] = [];
  const tokens = { get: async () => new Secret('t'), replace: async () => new Secret('u') };
  const http = async (request: HttpRequest) => { sent.push(request); const status = answer(); return { status, headers: {}, body: '', bytes: Buffer.alloc(0) }; };
  return { sent, write: createWriteClient(GRAPH, policy, { http, clock: new FakeClock(), tokens, signal: new AbortController().signal, timeoutMs: 1_000 }, own) };
}

test('a message is given files, sent or deleted only if the writer has made it, and only within the policy', async () => {
  const outcomes = async (own: string[], policy: Parameters<typeof client>[1]) => {
    const { write, sent } = client(new Set(own), policy);
    const all = [];
    for (const request of requests) all.push(await write(request, async () => {}).then(() => 'sent', (error: MailtrixError) => error.code));
    assert.equal(sent.length, all.filter((one) => one === 'sent').length);
    return all;
  };
  const no = 'write_not_allowed';
  assert.deepEqual(await outcomes([], 'gated_send'), [no, no, no, no]);
  assert.deepEqual(await outcomes(['a'], 'gated_send'), [no, no, no, no]);
  assert.deepEqual(await outcomes(['a+b'], 'gated_send'), ['sent', 'sent', 'sent', 'sent']);
  assert.deepEqual(await outcomes(['a+b'], 'drafts_only'), ['sent', 'sent', no, 'sent']);
  assert.deepEqual(await outcomes(['a+b'], 'read_only'), [no, no, no, no]);
});

test('an unclear answer means what the request says, and the gate runs before each try', async () => {
  const status = [503, 503, 401, 204];
  const { write, sent } = client(new Set(['a+b']), 'gated_send', () => status.shift()!);
  await assert.rejects(write({ ...requests[0]!, unclear: 'network_error' }, async () => {}), { code: 'network_error' });
  await assert.rejects(write(requests[2]!, async () => {}), { code: 'outcome_unknown' });
  let gates = 0;
  await write(requests[3]!, async () => { gates += 1; });
  assert.deepEqual([gates, sent.length, 'body' in sent[3]!, sent[3]!.headers?.['authorization']], [2, 4, false, 'Bearer u']);
});
