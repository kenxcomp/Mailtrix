import { Worker } from 'node:worker_threads';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { ExtractedFile } from './extract.ts';
import { unreadableMessage, type ParsedMail } from './message.ts';
import type { ParseJob, ParseReply, ParseWork } from './parse-worker.ts';

export interface ContentParser {
  /**
   * Never rejects because of the content: a timeout, crash or malformed source gives `status: 'failed'`
   * with whatever headers could be read safely. `complete` is false when the source was cut.
   */
  parse(source: Uint8Array, options: { complete: boolean }): Promise<ParsedMail>;
  /**
   * The bytes of these attachments, by their place in the list that `parse` makes of the same source, or of all. In the
   * worker as well. Rejects if a place does not exist or the source cannot be read.
   */
  extract(source: Uint8Array, positions: readonly number[] | 'all', limits: { files: number; bytes: number }): Promise<ExtractedFile[]>;
  close(): Promise<void>;
}

const START_TIMEOUT_MS = 30_000;
const HEAP_LIMIT_MB = 256;
/** For the largest original. */
const EXTRACT_TIMEOUT_MS = 60_000;
/** `.ts` when run from source, `.js` from `dist`. */
const WORKER_URL = new URL(`./parse-worker${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url);

export type { ExtractedFile } from './extract.ts';

/** One worker thread, replaced after a timeout. `timeoutMs` starts when parsing starts. */
export function createContentParser(options: { timeoutMs?: number } = {}): ContentParser {
  const timeoutMs = options.timeoutMs ?? LIMITS.parseTimeoutMs;
  let worker: Promise<Worker> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let nextId = 1;
  const closing = new AbortController();
  const closed = () => new MailtrixError('conflict', 'the parser was closed');

  const launch = (): Promise<Worker> => {
    const forget = () => { if (worker === starting) worker = null; };
    const starting = startWorker();
    starting.then((started) => started.once('exit', forget), forget);
    return starting;
  };

  /** One after the other. `read` gets each answer and says whether it was the last one. False if the worker crashed or was too slow. */
  const run = (job: ParseWork, limitMs: number, read: (reply: ParseReply) => boolean): Promise<boolean> => {
    const result = queue.then(async () => {
      if (closing.signal.aborted) throw closed();
      const current = await (worker ??= launch());
      if (closing.signal.aborted) throw closed();
      const alive = await runJob(current, { id: nextId++, ...job }, limitMs, closing.signal, read);
      if (!alive) { worker = null; await current.terminate(); }
      // Stopping the daemon must not make a healthy message look unreadable.
      if (closing.signal.aborted) throw closed();
      return alive;
    });
    queue = result.catch(() => {});
    return result;
  };

  return {
    async parse(source, { complete }) {
      let message = unreadableMessage();
      await run({ kind: 'parse', source, complete }, timeoutMs, (reply) => {
        if (reply.kind !== 'headers' && reply.kind !== 'done') return false;
        message = reply.message;
        return reply.kind === 'done';
      });
      return message;
    },
    async extract(source, positions, limits) {
      let answer: Extract<ParseReply, { kind: 'extracted' | 'refused' }> | null = null as Extract<ParseReply, { kind: 'extracted' | 'refused' }> | null;
      await run({ kind: 'extract', source, positions, limits }, Math.max(timeoutMs, EXTRACT_TIMEOUT_MS), (reply) => {
        if (reply.kind !== 'extracted' && reply.kind !== 'refused') return false;
        answer = reply;
        return true;
      });
      if (answer?.kind === 'extracted') return answer.files;
      throw answer === null ? new MailtrixError('attachment_unavailable', 'the original cannot be read') : new MailtrixError(answer.code, answer.message);
    },
    async close() {
      closing.abort();
      const current = await worker?.catch(() => null);
      worker = null;
      await current?.terminate();
      await queue;
    },
  };
}

function startWorker(): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB }, env: {}, stdout: true, stderr: true });
    // Timers keep the process alive while there is work. An idle worker must not.
    worker.unref();
    const fail = () => { clearTimeout(timer); void worker.terminate(); reject(new MailtrixError('protocol_error', 'the parser could not be started')); };
    const timer = setTimeout(fail, START_TIMEOUT_MS);
    worker.once('error', fail);
    worker.once('message', () => {
      clearTimeout(timer);
      worker.off('error', fail);
      // Every failure ends the worker, and `exit` is what the callers watch.
      worker.on('error', () => {});
      resolve(worker);
    });
  });
}

function runJob(worker: Worker, job: ParseJob, timeoutMs: number, signal: AbortSignal, read: (reply: ParseReply) => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (alive: boolean) => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('exit', onExit);
      signal.removeEventListener('abort', onExit);
      resolve(alive);
    };
    const onExit = () => finish(false);
    const onMessage = (reply: ParseReply) => { if (reply.kind !== 'ready' && reply.id === job.id && read(reply)) finish(true); };
    const timer = setTimeout(onExit, timeoutMs);
    worker.on('message', onMessage);
    worker.on('exit', onExit);
    signal.addEventListener('abort', onExit, { once: true });
    worker.postMessage(job);
  });
}
