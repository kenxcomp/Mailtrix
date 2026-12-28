import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { decodeFrame, encodeFrame } from '../../src/chat/feishu/frame.ts';
import { connectSocket } from '../../src/chat/socket.ts';
import { readFrame, writeFrame } from '../support/feishu-frames.ts';
import { OPCODES, WebSocketServer } from '../support/websocket-server.ts';

const start = async (t: TestContext) => { const server = await WebSocketServer.start(); t.after(() => server.stop()); return server; };
const open = (server: WebSocketServer, signal: AbortSignal, maxMessageBytes = 1000) => connectSocket({ url: `${server.url}/ws?ticket=private-ticket`, maxMessageBytes }, signal);

test('the frame codec agrees with an independent one, keeps what it does not know and refuses broken input', () => {
  const wire = { seq: 5n, log: 2n ** 63n + 1n, service: -7, method: 1, headers: { type: 'event', message_id: 'm', leer: '' }, payload: Buffer.from('Grüße 你好'), encoding: 'gzip', type: 'json', logNew: 'x1' };
  const frame = decodeFrame(writeFrame(wire));
  assert.equal(frame.service, -7);
  assert.deepEqual(readFrame(encodeFrame(frame)), wire);
  const extra = Buffer.concat([writeFrame(wire), Buffer.from([0x50, 1])]);
  assert.equal(decodeFrame(extra).method, 1, 'a field of a later version');
  const whole = writeFrame(wire);
  let refused = 0;
  for (let length = 1; length < whole.length; length += 1) try { decodeFrame(whole.subarray(0, length)); } catch { refused += 1; }
  assert.ok(refused > whole.length / 2, 'a frame that is cut off');
  for (const bytes of [Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]), Buffer.alloc(20, 0xff), Buffer.from('not a frame at all')]) assert.throws(() => decodeFrame(bytes));
});

test('the connector gives whole messages in order, answers in binary and ends with null', async (t) => {
  const server = await start(t);
  const socket = await open(server, new AbortController().signal);
  const [peer] = server.peers;
  peer!.send('one'); peer!.send('tw', OPCODES.binary, false); peer!.send('o', OPCODES.continuation);
  assert.equal(Buffer.from((await socket.receive())!).toString(), 'one');
  assert.equal(Buffer.from((await socket.receive())!).toString(), 'two');
  const said = new Promise<string>((resolve) => { peer!.onMessage = (data) => resolve(data.toString()); });
  socket.send(Buffer.from('hello'));
  assert.equal(await said, 'hello');
  const last = socket.receive();
  peer!.close();
  assert.equal(await last, null);
  assert.equal(await socket.receive(), null);
  socket.send(Buffer.from('nobody listens'));
});

test('a refused, hanging or broken connection fails without its address, and what is not allowed ends it', async (t) => {
  const server = await start(t);
  const plain = (error: unknown) => error instanceof Error && !/ticket|127\.0\.0\.1/.test(`${error.message} ${error.stack} ${String(error.cause)}`);
  server.refuse = 403;
  await assert.rejects(open(server, new AbortController().signal), plain);
  server.refuse = 'hang';
  const stop = new AbortController();
  const hanging = open(server, stop.signal);
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(hanging, plain);
  server.refuse = null;
  for (const [data, opcode] of [[Buffer.alloc(1001), OPCODES.binary], ['text', OPCODES.text]] as const) {
    const socket = await open(server, new AbortController().signal);
    const next = socket.receive();
    server.peers.at(-1)!.send(data, opcode);
    await assert.rejects(next, { code: 'protocol_error' });
  }
  const socket = await open(server, new AbortController().signal);
  const next = socket.receive();
  server.peers.at(-1)!.destroy();
  assert.equal(await next, null);
  const ended = new AbortController();
  const last = await open(server, ended.signal);
  const waiting = last.receive();
  ended.abort();
  assert.equal(await waiting, null);
});
