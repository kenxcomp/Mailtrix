import { MailtrixError } from '../domain/errors.ts';
import type { SocketConnection, SocketConnector } from '../domain/ports.ts';

/** Messages that nobody has taken yet. A server that sends more than the program can read is cut off. */
const WAITING_MAX = 64;

const failed = () => new MailtrixError('network_error', 'the connection to the chat service failed');

/** The built-in connector. It uses the WebSocket client of Node. No error holds the address. */
export const connectSocket: SocketConnector = ({ url, maxMessageBytes }, signal) => new Promise<SocketConnection>((resolve, reject) => {
  if (signal.aborted) { reject(failed()); return; }
  let socket: WebSocket;
  try { socket = new WebSocket(url); } catch { reject(failed()); return; }
  socket.binaryType = 'arraybuffer';
  const waiting: Uint8Array[] = [];
  let readers: { resolve: (message: Uint8Array | null) => void; reject: (error: unknown) => void }[] = [];
  let ended = false;
  let broken: MailtrixError | null = null;

  const end = (error: MailtrixError | null = null) => {
    if (ended) return;
    ended = true;
    broken = error;
    if (error) waiting.length = 0;
    signal.removeEventListener('abort', stop);
    for (const reader of readers) if (error) reader.reject(error); else reader.resolve(null);
    readers = [];
    try { socket.close(); } catch { /* It was not open. */ }
    // Does nothing after the handshake.
    reject(failed());
  };
  const stop = () => { waiting.length = 0; end(); };
  signal.addEventListener('abort', stop, { once: true });

  socket.addEventListener('close', () => end());
  socket.addEventListener('error', () => end());
  socket.addEventListener('message', ({ data }: { data: unknown }) => {
    if (ended) return;
    if (!(data instanceof ArrayBuffer) || data.byteLength > maxMessageBytes || waiting.length >= WAITING_MAX) { end(new MailtrixError('protocol_error', 'the chat service sent something that is not allowed')); return; }
    const reader = readers.shift();
    if (reader) reader.resolve(new Uint8Array(data)); else waiting.push(new Uint8Array(data));
  });
  socket.addEventListener('open', () => {
    if (ended) return;
    resolve({
      receive() {
        const next = waiting.shift();
        if (next) return Promise.resolve(next);
        if (broken) return Promise.reject(broken);
        return ended ? Promise.resolve(null) : new Promise((take, refuse) => { readers.push({ resolve: take, reject: refuse }); });
      },
      send(message) { if (!ended && socket.readyState === WebSocket.OPEN) socket.send(message as Uint8Array<ArrayBuffer>); },
      close: stop,
    });
  });
});
