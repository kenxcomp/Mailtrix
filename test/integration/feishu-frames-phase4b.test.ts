import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFrame, encodeFrame, type Frame } from '../../src/chat/feishu/frame.ts';
import { connectSocket } from '../../src/chat/socket.ts';
import { readFrame, writeFrame } from '../support/feishu-frames.ts';
import { WebSocketServer } from '../support/websocket-server.ts';
import { until } from './chat-harness.ts';

test('FS-01 frame bytes, unknown fields, uint64 and malformed lengths', { timeout: 5_000 }, () => {
  const wire = { seq: 300n, log: 2n ** 64n - 1n, service: 1, method: 1, headers: { type: 'event' }, payload: Buffer.from('{}') };
  const frame: Frame = { seqId: wire.seq, logId: wire.log, service: 1, method: 1,
    headers: [{ key: 'type', value: 'event' }], payloadEncoding: null, payloadType: null,
    payload: new Uint8Array(wire.payload), logIdNew: null };
  const known = Buffer.from('08ac0210ffffffffffffffffff01180120012a0d0a047479706512056576656e7442027b7d', 'hex');
  const normalize = (decoded: Frame) => ({ ...decoded, payload: new Uint8Array(decoded.payload!) });
  assert.deepEqual(Buffer.from(encodeFrame(frame)), known);
  assert.deepEqual(readFrame(encodeFrame(frame)), wire);
  assert.deepEqual(normalize(decodeFrame(writeFrame(wire))), frame);
  assert.deepEqual(normalize(decodeFrame(Buffer.concat([known, Buffer.from([0x50, 0x01, 0x5a, 0x02, 0xff, 0xff])]))), frame);
  for (const malformed of [Buffer.alloc(0), known.subarray(0, 3), known.subarray(0, -1), Buffer.alloc(1024 * 1024 + 1)]) {
    assert.throws(() => decodeFrame(malformed), { code: 'protocol_error' });
  }
});

test('SOCK-01 loopback binary exchange and remote close', { timeout: 6_000 }, async (t) => {
  const server = await WebSocketServer.start();
  t.after(() => server.stop());
  const socket = await connectSocket({ url: server.url, maxMessageBytes: 128 }, AbortSignal.timeout(4_000));
  t.after(() => socket.close());
  const payload = Buffer.from([0, 255, 128, 1]);
  socket.send(payload);
  const received = await until('binary data at loopback peer', () => server.peers[0]?.messages[0]);
  assert.deepEqual(received.data, payload);
  server.peers[0]!.send(payload);
  assert.deepEqual(Buffer.from((await socket.receive())!), payload);
  server.peers[0]!.close();
  assert.equal(await socket.receive(), null);
});

test('SOCK-01 refused and aborted handshakes and oversized binary data', { timeout: 8_000 }, async (t) => {
  const server = await WebSocketServer.start();
  t.after(() => server.stop());
  const input = { url: server.url, maxMessageBytes: 16 };
  server.refuse = 403;
  await assert.rejects(connectSocket(input, AbortSignal.timeout(2_000)));
  assert.equal(server.handshakes.length, 1, 'the refusal must come from the loopback handshake');
  server.refuse = 'hang';
  const cancel = new AbortController();
  const pending = assert.rejects(connectSocket(input, cancel.signal));
  try { await until('pending handshake', () => server.handshakes.length === 2); }
  finally { cancel.abort(); }
  await pending;
  server.refuse = null;
  const socket = await connectSocket(input, AbortSignal.timeout(2_000));
  t.after(() => socket.close());
  server.peers[0]!.send(Buffer.alloc(17));
  assert.equal(await socket.receive().catch(() => null), null);
});
