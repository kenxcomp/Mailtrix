import { ImapFlow, type ImapAttribute, type ImapFlowError, type ImapFlowOptions, type ImapResponse } from 'imapflow';
import { encodePath, getStatusCode, normalizePath } from 'imapflow/lib/tools.js';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { Secret } from '../../domain/secret.ts';
import type { EngineTimings, ImapAccountConfig } from '../../domain/types.ts';
import { toSafeError } from './errors.ts';
import { tlsOptions } from './tls-policy.ts';

/** For the types of the neighboring files, so `imapflow` is imported in one place only. */
export type { FetchMessageObject, ImapFlow, ImapFlowError, ImapResponse } from 'imapflow';

/** `connectionError` is the first `error` event of the client. */
export interface ImapConnection { client: ImapFlow; connectionError: () => unknown }

/** The only module that imports `imapflow`. Logs in under the transport rules of plan section 6.3. `signal` closes the connection. `beforeLogin` throws to stop the login. */
export async function openConnection(timings: EngineTimings, account: ImapAccountConfig, credential: Secret, signal: AbortSignal, beforeLogin: () => void = () => {}): Promise<ImapConnection> {
  if (signal.aborted) throw stopped();
  let connectionError: unknown = null;
  const client = new ImapFlow({
    host: account.host, port: account.port, secure: account.tlsMode === 'tls',
    // Unset, the library would continue without encryption when STARTTLS is missing.
    ...(account.tlsMode === 'starttls' ? { doSTARTTLS: true } : {}),
    // The library reads the password only when it logs in, which is after the greeting and STARTTLS.
    auth: { user: account.username, get pass() { beforeLogin(); return credential.reveal(); } },
    tls: tlsOptions(account), clientInfo: { name: 'Mailtrix' },
    logger: false, disableCompression: true, disableAutoIdle: true, disableAutoEnable: true, disableIMAP4rev2: true,
    maxLiteralSize: LIMITS.maxLiteralBytes, maxResponseSize: LIMITS.maxResponseBytes,
    connectionTimeout: timings.connectTimeoutMs ?? LIMITS.connectTimeoutMs,
    greetingTimeout: timings.greetingTimeoutMs ?? LIMITS.greetingTimeoutMs,
    socketTimeout: timings.socketIdleTimeoutMs ?? LIMITS.socketIdleTimeoutMs,
  } as ImapFlowOptions);
  // Stays attached for good: an `error` event without a listener would end the daemon.
  client.on('error', (error) => { connectionError ??= error; });
  const abort = () => client.close();
  signal.addEventListener('abort', abort, { once: true });
  client.once('close', () => signal.removeEventListener('abort', abort));
  try {
    await client.connect();
  } catch (error) {
    client.close();
    signal.removeEventListener('abort', abort);
    throw signal.aborted ? stopped() : toSafeError(error, connectionError);
  }
  // The library would otherwise add these items to every FETCH on its own.
  client.capabilities.delete('OBJECTID');
  client.capabilities.delete('X-GM-EXT-1');
  return { client, connectionError: () => connectionError };
}

function stopped(): MailtrixError { return new MailtrixError('network_error', 'the connection was stopped'); }

const LOGOUT_TIMEOUT_MS = 5_000;

/** The outcome does not matter: the socket is dropped either way. */
export async function closeConnection(client: ImapFlow): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, LOGOUT_TIMEOUT_MS); });
  try {
    await Promise.race([client.logout().catch(() => {}), expired]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

/**
 * The tagged `NO` or `BAD` to a command. `effect`: the server had reported an effect of the command before.
 * `code` is the response code in upper case.
 */
export class CommandRefused extends Error {
  readonly code: string; readonly effect: boolean;
  constructor(code: string, effect: boolean) { super('the server refused the command'); this.code = code; this.effect = effect; }
}

export const atom = (value: string): ImapAttribute => ({ type: 'ATOM', value });
export const uidSet = (uid: number): ImapAttribute => ({ type: 'SEQUENCE', value: String(uid) });
export const literal = (bytes: Uint8Array): ImapAttribute => ({ type: 'LITERAL', value: Buffer.from(bytes), synchronizing: true } as ImapAttribute);
/** The path as given, without the prefix that the library adds to a path of its own methods. */
export function mailboxName(client: ImapFlow, path: string): ImapAttribute {
  const encoded = encodePath(client, path);
  return { type: encoded.includes('&') ? 'STRING' : 'ATOM', value: encoded };
}
export const isSameMailbox = (client: ImapFlow, own: string, path: string): boolean => own === path || normalizePath(client, own) === normalizePath(client, path);

interface Answer { response: ImapResponse; next: () => void }
/** Not part of the library's declared types, but of every command that it sends itself. */
interface Executor { exec(name: string, attributes: ImapAttribute[], options: { untagged: Record<string, (line: ImapResponse) => Promise<void>> }): Promise<Answer> }

/**
 * Sends one command and waits for its tagged answer. The library's own methods for changes hide whether a failure was a
 * refusal or a lost connection, and that decides whether a change may be repeated. Every error but `CommandRefused` means
 * that nobody knows: also a `NO` without a tag, which the library reports as if it were an answer.
 */
export async function command(client: ImapFlow, name: string, attributes: ImapAttribute[], onFetch: (row: ImapResponse) => void = () => {}): Promise<void> {
  let effect = false;
  const untagged = {
    OK: async (line: ImapResponse) => { if (getStatusCode(line) === 'COPYUID') effect = true; },
    EXPUNGE: async () => { effect = true; },
    FETCH: async (line: ImapResponse) => onFetch(line),
  };
  let answer: Answer;
  try {
    answer = await (client as unknown as Executor).exec(name, attributes, { untagged });
  } catch (caught) {
    const error = caught as ImapFlowError;
    if ((error.responseStatus !== 'NO' && error.responseStatus !== 'BAD') || error.code === 'MissingTag') throw caught;
    throw new CommandRefused(error.code === 'ETHROTTLE' ? 'THROTTLED' : getStatusCode(error.response as ImapResponse) || '', effect);
  }
  answer.next();
  // The library takes a certain wording of NO for a success.
  if (answer.response.command?.toUpperCase() !== 'OK') throw new CommandRefused(getStatusCode(answer.response) || '', effect);
}
