import { setTimeout as delay } from 'node:timers/promises';
import { MailtrixError } from '../../domain/errors.ts';
import type { Clock, SocketConnection } from '../../domain/ports.ts';
import { BotChanged } from '../inbound.ts';
import type { ChatSink } from '../transport.ts';
import { pingOf } from './endpoint.ts';
import { messageOfEvent } from './events.ts';
import { decodeFrame, encodeFrame, type Frame } from './frame.ts';
import { EventParts } from './parts.ts';

const CONTROL = 0;
const DATA = 1;
const ACCEPTED = 200;
/** Feishu pushes the event again. */
const REFUSED = 500;

export interface ConnectionDeps { clock: Clock; appId: string; botId: string; answerMs: number }

/**
 * One long connection until it ends (plan 4B, section 6.3). An event is answered only after its message is stored, so that a
 * crash before that makes Feishu push it again. Resolves with the number of frames that could not be used.
 */
export async function serveConnection(socket: SocketConnection, { service, pingMs }: { service: number; pingMs: number }, deps: ConnectionDeps, sink: ChatSink, signal: AbortSignal): Promise<number> {
  const { clock } = deps;
  const now = () => clock.now().getTime();
  const over = new AbortController();
  const parts = new EventParts();
  let interval = pingMs;
  /** Aborted when the server has changed the interval, so that the new one counts at once. */
  let changed = new AbortController();
  let heard = now();
  let dropped = 0;

  const keepAlive = async () => {
    for (;;) {
      const waited = interval;
      try { await clock.sleep(waited, AbortSignal.any([over.signal, changed.signal])); } catch {
        if (over.signal.aborted) return;
        changed = new AbortController();
        continue;
      }
      // A connection that died without a word looks open for ever.
      if (now() - heard >= 2 * waited) { socket.close(); return; }
      socket.send(encodeFrame({ seqId: 0n, logId: 0n, service, method: CONTROL, headers: [{ key: 'type', value: 'ping' }], payloadEncoding: null, payloadType: null, payload: new Uint8Array(), logIdNew: null }));
    }
  };
  const stop = () => socket.close();
  signal.addEventListener('abort', stop, { once: true });
  const pings = keepAlive().catch(() => {});
  try {
    for (;;) {
      const bytes = await socket.receive();
      if (bytes === null || signal.aborted) return dropped;
      heard = now();
      let frame: Frame;
      try { frame = decodeFrame(bytes); } catch { dropped += 1; continue; }
      const type = headerOf(frame, 'type');
      if (frame.method === CONTROL) {
        const asked = type === 'pong' ? configOf(frame) : null;
        if (asked !== null && asked !== interval) { interval = asked; changed.abort(); }
        continue;
      }
      const answer = frame.method === DATA ? await answerTo(frame, type, parts, deps, sink) : null;
      if (answer === null) dropped += 1;
      else if (answer !== 'incomplete') {
        socket.send(encodeFrame({ ...frame, headers: [...frame.headers, { key: 'biz_rt', value: String(Math.max(0, now() - heard)) }], payload: new TextEncoder().encode(JSON.stringify({ code: answer.code })) }));
        if (answer.changed) throw answer.changed;
      }
    }
  } finally {
    over.abort();
    signal.removeEventListener('abort', stop);
    socket.close();
    await pings;
  }
}

const headerOf = ({ headers }: Frame, name: string): string | undefined => headers.find(({ key }) => key === name)?.value;
function configOf({ payload }: Frame): number | null {
  if (payload === null || payload.length === 0) return null;
  try { return pingOf(jsonOf(payload)); } catch { return null; }
}
const jsonOf = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

/** Null for something that is no event: it is never answered as if it had been dealt with. */
async function answerTo(frame: Frame, type: string | undefined, parts: EventParts, deps: ConnectionDeps, sink: ChatSink): Promise<{ code: number; changed?: BotChanged } | 'incomplete' | null> {
  if (type === 'card') return { code: ACCEPTED };
  if (type !== 'event') return null;
  const bytes = parts.add({ id: headerOf(frame, 'message_id') ?? '', count: Number(headerOf(frame, 'sum') ?? 1), index: Number(headerOf(frame, 'seq') ?? 0), bytes: frame.payload ?? new Uint8Array() }, deps.clock.now().getTime());
  if (bytes === 'invalid') return null;
  if (bytes === null) return 'incomplete';
  let body: unknown;
  try { body = jsonOf(bytes); } catch { return null; }
  const message = messageOfEvent(body, deps);
  if (message === null) return null;
  if (message === 'ignored') return { code: ACCEPTED };
  const over = new AbortController();
  const stored = sink.store([message]).then((): { code: number } => ({ code: ACCEPTED }), (error: unknown): { code: number; changed?: BotChanged } => {
    // Anything else means that this process may not go on, and so it must not answer either.
    if (!(error instanceof MailtrixError)) throw error;
    return { code: REFUSED, ...(error instanceof BotChanged ? { changed: error } : {}) };
  });
  // Later than this Feishu would not take the answer any more. What is stored later is known when it comes again.
  const late = delay(deps.answerMs, { code: REFUSED }, { signal: over.signal });
  late.catch(() => {});
  stored.catch(() => {});
  try { return await Promise.race([stored, late]); } finally { over.abort(); }
}
