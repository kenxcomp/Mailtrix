import { parentPort } from 'node:worker_threads';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';
import { extractFiles, type ExtractedFile, type ExtractJob } from './extract.ts';
import { unreadableMessage, type ParsedMail } from './message.ts';
import { parseBody, parseHeaders } from './parse-message.ts';

export type ParseWork = { source: Uint8Array } & ({ kind: 'parse'; complete: boolean } | ({ kind: 'extract' } & ExtractJob));
export type ParseJob = { id: number } & ParseWork;
/** The headers come first, so they survive when the body stops the worker. */
export type ParseReply =
  | { kind: 'ready' } | { kind: 'headers' | 'done'; id: number; message: ParsedMail }
  | { kind: 'extracted'; id: number; files: ExtractedFile[] } | { kind: 'refused'; id: number; code: ErrorCode; message: string };

const port = parentPort!;
const reply = (message: ParseReply) => port.postMessage(message);

port.on('message', async (job: ParseJob) => {
  const bytes = Buffer.from(job.source.buffer, job.source.byteOffset, job.source.byteLength);
  if (job.kind === 'extract') await extract(job.id, bytes, job);
  else await parse(job.id, bytes, job.complete);
});
reply({ kind: 'ready' });

async function parse(id: number, bytes: Buffer, complete: boolean): Promise<void> {
  let message = unreadableMessage();
  try {
    message = await parseHeaders(bytes);
    reply({ kind: 'headers', id, message });
    message = await parseBody(bytes, complete, message);
  } catch {
    // Unreadable content is a result, not a fault: `message` still says `failed`.
  }
  reply({ kind: 'done', id, message });
}

async function extract(id: number, bytes: Buffer, job: ExtractJob): Promise<void> {
  try {
    reply({ kind: 'extracted', id, files: await extractFiles(bytes, job) });
  } catch (error) {
    // Anything else could repeat a part of the content.
    const { code, safeMessage } = error instanceof MailtrixError ? error : new MailtrixError('attachment_unavailable', 'the original cannot be read');
    reply({ kind: 'refused', id, code, message: safeMessage });
  }
}
