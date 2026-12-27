import { createHash } from 'node:crypto';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Clock, CredentialStore, HttpTransport, MailSession } from '../domain/ports.ts';
import type { AccountConfig, EngineTimings, ImapAccountConfig, MessageMeta, OAuthAccountConfig } from '../domain/types.ts';
import type { GmailPacers } from '../providers/gmail/pacing.ts';
import { createImapProvider } from '../providers/imap/provider.ts';
import { transferTime } from '../providers/transfer-time.ts';
import type { MessagePlace } from '../storage/source-messages.ts';
import { contentKey } from '../sync/content-key.ts';
import { createFeedProviders, REQUEST_TIMEOUT_MS } from './feed-sessions.ts';
import type { TokenSource } from './token-source.ts';

/** What reading at the provider needs. Nothing here can change a mailbox. */
export interface OriginalDeps {
  clock: Clock; http: HttpTransport; credentials: CredentialStore; tokens: TokenSource; pacers: GmailPacers; timings: EngineTimings;
}
/** `size`: how many bytes to expect. `places`: where the last sync saw it. */
export interface Original { contentKey: string; size: number; places: readonly MessagePlace[] }

/** The message is not where the last sync saw it. The next one may find it somewhere else. */
export class NotInPlace extends MailtrixError { constructor() { super('conflict', 'the original is not where the last sync saw it'); } }
const changed = () => new MailtrixError('conflict', 'the original at the provider is not the stored one any more');
const tooLarge = () => new MailtrixError('message_too_large', `the original has more than ${LIMITS.originalMaxBytes} bytes`);

/** The complete source of a stored message, read once more and checked to be that message (plan 4A, section 6.7). It is never written anywhere. */
export function readOriginal(deps: OriginalDeps, account: AccountConfig, original: Original, signal: AbortSignal): Promise<Uint8Array> {
  return account.provider === 'imap' ? fromImap(deps, account, original, signal) : fromFeed(deps, account, original, signal);
}

/** The id of such a message never belongs to another one. */
async function fromFeed({ clock, http, tokens, pacers, timings }: OriginalDeps, account: OAuthAccountConfig, original: Original, signal: AbortSignal): Promise<Uint8Array> {
  const size = Math.min(original.size, LIMITS.originalMaxBytes);
  const { adapter, prefix } = createFeedProviders({ http, clock, pacers, timeoutMs: transferTime(size, timings.socketIdleTimeoutMs ?? REQUEST_TIMEOUT_MS) })[account.provider];
  if (!original.contentKey.startsWith(`${prefix}:`)) throw changed();
  const source = await adapter.connect(account, tokens.forAccount(account), signal).source(original.contentKey.slice(prefix.length + 1), original.size, LIMITS.originalMaxBytes);
  if (source === null) throw changed();
  if (!source.complete) throw tooLarge();
  return source.bytes;
}

async function fromImap({ credentials, timings }: OriginalDeps, account: ImapAccountConfig, original: Original, stop: AbortSignal): Promise<Uint8Array> {
  if (original.places.length === 0) throw new NotInPlace();
  const credential = await credentials.get(account.credentialRef);
  const limit = new AbortController();
  const session = await createImapProvider(timings).connect(account, credential, AbortSignal.any([stop, limit.signal]));
  let timer: NodeJS.Timeout | undefined;
  let graceful = false;
  try {
    const found = await locate(session, original.places);
    if (found === null) throw new NotInPlace();
    if (found.size > LIMITS.originalMaxBytes) throw tooLarge();
    // Connecting has limits of its own.
    timer = setTimeout(() => limit.abort(), transferTime(found.size));
    const source = await readToEnd(session, found);
    if (!isStored(source, found, original.contentKey)) throw changed();
    graceful = true;
    return source;
  } catch (error) {
    throw limit.signal.aborted ? new MailtrixError('timeout', 'reading the original took too long') : error;
  } finally {
    clearTimeout(timer);
    if (graceful) await session.close();
    else session.destroy();
  }
}

/** Opens the first mailbox that still has the message under its number. */
async function locate(session: MailSession, places: readonly MessagePlace[]): Promise<MessageMeta | null> {
  for (const { mailbox, uidValidity, uid } of places) {
    try {
      if ((await session.openMailbox(mailbox)).uidValidity !== uidValidity) continue;
    } catch (error) {
      if (error instanceof MailtrixError && error.code === 'mailbox_missing') continue;
      throw error;
    }
    const meta = (await session.fetchMetadata([uid])).get(uid);
    if (meta) return meta;
  }
  return null;
}

/** A short piece is the end only if nothing follows it, because some servers announce sizes that are not exact. */
async function readToEnd(session: MailSession, { uid, size }: MessageMeta): Promise<Uint8Array> {
  const pieces: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const piece = await session.fetchSource(uid, LIMITS.originalPieceBytes, read);
    if (piece === null && read === 0) throw new NotInPlace();
    if (piece === null || piece.length === 0) break;
    pieces.push(piece);
    read += piece.length;
    if (read > LIMITS.originalMaxBytes) throw tooLarge();
    if (piece.length < LIMITS.originalPieceBytes && read >= size) break;
  }
  return Buffer.concat(pieces);
}

/**
 * Whether these bytes make the stored content key. Of a mail that was cut the key covers only the beginning, so there the
 * announced size has to be reached exactly: the end of an incomplete answer would look like the end of the mail.
 */
function isStored(source: Uint8Array, meta: MessageMeta, key: string): boolean {
  if (key.startsWith('full:')) return key === `full:${createHash('sha256').update(source).digest('hex')}`;
  return key.startsWith('cut:') && source.length === meta.size && key === contentKey(source.subarray(0, LIMITS.sourceMaxBytes), false, meta);
}
