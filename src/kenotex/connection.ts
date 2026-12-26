import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Redactor } from '../credentials/redactor.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { KENOTEX_FILES, KENOTEX_MIN_API_VERSION } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Dispatch } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';

export interface KenotexOptions { /** Null where nobody named a folder: then nothing is ever read. */ dir: string | null; redactor: Redactor; timeoutMs: number }
export interface KenotexRequest { method: 'GET' | 'POST'; path: string; body?: object }
/** A complete answer, whatever it says. `body` is null if it is not JSON. */
export interface KenotexAnswer { identity: string; status: number; body: unknown }

const LSOF = '/usr/sbin/lsof';
const HEALTH_MAX_BYTES = 64 * 1024;
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;

const identity = z.string().min(1).max(200).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
const apiVersion = z.number().int().min(KENOTEX_MIN_API_VERSION);
const instanceSchema = z.object({ apiVersion, identity, pid: z.number().int().min(2).max(2 ** 31 - 1), port: z.number().int().min(1).max(65535) });
const healthSchema = z.object({ status: z.literal('ok'), apiVersion, identity });

const unavailable = (message: string) => new MailtrixError('kenotex_unavailable', message, { requestSent: false });

/**
 * Sends one request with the token of Kenotex, after the checks of plan 3, section 6.9, in exactly this order. The token is
 * read in here and nowhere else, only when the process that Kenotex' own file names is known to hold the other end of the
 * very connection that will carry it. `expected` is the identity the user enabled, null before that. `dispatch` comes directly
 * before the request. Errors with `requestSent` true are unclear; every other one means that Kenotex got no request.
 */
export async function requestVerified({ dir, redactor, timeoutMs }: KenotexOptions, expected: string | null, request: KenotexRequest, signal: AbortSignal, dispatch?: Dispatch): Promise<KenotexAnswer> {
  if (dir === null) throw unavailable('no folder of Kenotex is known');
  const within = <T>(ms: number, step: (signal: AbortSignal) => Promise<T>) => limited(ms, signal, step);
  const instanceFile = join(dir, KENOTEX_FILES.instance);

  const before = await within(timeoutMs, () => readPrivate(instanceFile));
  const instance = parsed(instanceSchema, before);
  if (!instance) throw unavailable('the instance file of Kenotex is not valid');
  const { pid, port } = instance;
  if (!isOwnProcess(pid)) throw unavailable('Kenotex is not running');

  const health = await within(timeoutMs, async (limit) => {
    const socket = await connect(port, limit);
    try { return await exchange(socket, port, { method: 'GET', path: '/health' }, null, HEALTH_MAX_BYTES, limit); } finally { socket.destroy(); }
  });
  const seen = health.status === 200 ? parsed(healthSchema, health.text) : null;
  if (!seen || seen.identity !== instance.identity || seen.apiVersion !== instance.apiVersion) throw unavailable('what answers on the port of Kenotex is not the instance that its file names');
  if (expected !== null && seen.identity !== expected) throw unavailable('this is another Kenotex than the one that was enabled; run "mailtrix kenotex enable" again');

  const socket = await within(timeoutMs, (limit) => connect(port, limit));
  try {
    if (!await within(LIMITS.kenotexPeerCheckMs, (limit) => holdsOtherEnd(pid, port, socket.localPort!, limit))) throw unavailable('the connection does not lead to Kenotex');
    if (await within(timeoutMs, () => readPrivate(instanceFile)) !== before) throw unavailable('Kenotex was started anew meanwhile');
    const token = new Secret((await within(timeoutMs, () => readPrivate(join(dir, KENOTEX_FILES.token)))).trim());
    redactor.register(token, 'kenotex');
    if (!/^[\x21-\x7e]{16,1024}$/.test(token.reveal())) throw unavailable('the token file of Kenotex is not valid');

    await dispatch?.();
    // Lets the system tell about an end that has arrived already. A closed connection is not replaced by another one.
    await nextTurn();
    if (socket.destroyed || !socket.writable) throw unavailable('Kenotex closed the connection');
    const answer = await within(timeoutMs, (limit) => exchange(socket, port, request, token, ANSWER_MAX_BYTES, limit))
      .catch(() => { throw new MailtrixError('kenotex_unavailable', 'Kenotex did not answer', { requestSent: true }); });
    return { identity: seen.identity, status: answer.status, body: parsed(z.unknown(), answer.text) };
  } finally {
    socket.destroy();
  }
}

/** Whatever goes wrong in a step before the request means that Kenotex cannot be used now. */
async function limited<T>(ms: number, signal: AbortSignal, step: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  const ended = new Promise<never>((_, reject) => { const stop = () => reject(unavailable('Kenotex took too long')); if (limit.aborted) stop(); else limit.addEventListener('abort', stop, { once: true }); });
  ended.catch(() => {});
  try {
    // A file can wait for an answer of the user to a question of macOS, which no signal ends.
    return await Promise.race([step(limit), ended]);
  } catch (error) {
    throw error instanceof MailtrixError ? error : unavailable('Kenotex cannot be reached');
  }
}

/** Only a regular file that nobody but this user can read or write, and not through a link. */
async function readPrivate(path: string): Promise<string> {
  // Without waiting for the other side, should it be a pipe.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    throw unavailable(error.code === 'ENOENT' ? 'Kenotex is not running, or its local interface is off' : 'a file of Kenotex cannot be read');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) throw unavailable('a file of Kenotex is not private to this user');
    const buffer = Buffer.alloc(LIMITS.kenotexFileMaxBytes + 1);
    let size = 0;
    for (let read = -1; read !== 0 && size < buffer.length; size += read) read = (await file.read(buffer, size, buffer.length - size, null)).bytesRead;
    if (size > LIMITS.kenotexFileMaxBytes) throw unavailable('a file of Kenotex is larger than allowed');
    return buffer.toString('utf8', 0, size);
  } finally {
    await file.close();
  }
}

function parsed<T>(schema: z.ZodType<T>, text: string): T | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}

/** Only processes of the same user can be signalled. */
function isOwnProcess(pid: number): boolean { try { return process.kill(pid, 0); } catch { return false; } }

/** An address, not a name, and without a proxy. */
function connect(port: number, signal: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, signal });
    socket.once('error', () => { socket.destroy(); reject(unavailable('Kenotex cannot be reached')); });
    socket.once('connect', () => {
      // Kept for errors that come while nobody waits for one. Reading tells when the other side closes.
      socket.on('error', () => {}).resume();
      resolve(socket);
    });
  });
}

/**
 * Whether the process holds the server's end of the connection from `localPort`. The system lists connections as each side
 * sees them, so the own end, with the ports the other way round, does not count.
 */
async function holdsOtherEnd(pid: number, port: number, localPort: number, signal: AbortSignal): Promise<boolean> {
  const wanted = `n127.0.0.1:${port}->127.0.0.1:${localPort}`;
  for (;;) {
    const listed = await new Promise<string>((resolve) => {
      execFile(LSOF, ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:ESTABLISHED', '-Fn'], { signal, env: {}, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (_error, stdout) => resolve(stdout));
    });
    if (listed.split('\n').includes(wanted)) return true;
    if (signal.aborted) return false;
    // The process may not have accepted the connection yet.
    await delay(50, undefined, { signal }).catch(() => {});
  }
}

/** One request on a connection that exists. Follows no redirect. */
function exchange(socket: net.Socket, port: number, { method, path, body }: KenotexRequest, token: Secret | null, maxBytes: number, signal: AbortSignal): Promise<{ status: number; text: string }> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    // The library error is dropped: it can carry request data.
    const fail = () => { socket.destroy(); reject(new Error('no complete answer')); };
    const headers = {
      connection: 'close', accept: 'application/json', ...(token ? { authorization: `Bearer ${token.reveal()}` } : {}),
      ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
    };
    // With its own way to connect, the request uses no agent and so no proxy.
    const call = http.request({ host: '127.0.0.1', port, method, path, headers, signal, createConnection: () => socket }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) fail(); else chunks.push(chunk); });
      response.on('error', fail);
      response.on('end', () => { if (response.complete) resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }); else fail(); });
      response.on('close', fail);
    });
    call.on('error', fail);
    call.end(text);
  });
}
