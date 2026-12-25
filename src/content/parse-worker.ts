import { parentPort } from 'node:worker_threads';
import { unreadableMessage, type ParsedMail } from './message.ts';
import { parseBody, parseHeaders } from './parse-message.ts';

export interface ParseJob { id: number; source: Uint8Array; complete: boolean }
/** The headers come first, so they survive when the body stops the worker. */
export type ParseReply = { kind: 'ready' } | { kind: 'headers' | 'done'; id: number; message: ParsedMail };

const port = parentPort!;
const reply = (message: ParseReply) => port.postMessage(message);

port.on('message', async ({ id, source, complete }: ParseJob) => {
  const bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  let message = unreadableMessage();
  try {
    message = await parseHeaders(bytes);
    reply({ kind: 'headers', id, message });
    message = await parseBody(bytes, complete, message);
  } catch {
    // Unreadable content is a result, not a fault: `message` still says `failed`.
  }
  reply({ kind: 'done', id, message });
});
reply({ kind: 'ready' });
