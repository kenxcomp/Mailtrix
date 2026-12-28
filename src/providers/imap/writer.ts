import { PartialChange } from '../../actions/ports.ts';
import { KEYWORD } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { ActionResult, Dispatch } from '../../domain/ports.ts';
import type { RemoteTarget } from '../../domain/contracts/write-schemas.ts';
import {
  atom, closeConnection, command, CommandRefused, isSameMailbox, literal, mailboxName, uidSet, type ImapConnection, type ImapFlow, type ImapResponse,
} from './client.ts';
import { transferTime } from '../transfer-time.ts';
import { toSafeError } from './errors.ts';
import { checkDestination } from './folder-move.ts';

type ImapTarget = Extract<RemoteTarget, { provider: 'imap' }>;
interface Place { client: ImapFlow; uid: number; flags: Set<string>; permanentFlags: ReadonlySet<string> }
/** Handles one location that exists. `already`: it is as wanted. */
type Change = (place: Place, dispatch: Dispatch) => Promise<'done' | 'already'>;

const DELETED = '\\Deleted';

/**
 * Changes messages over connections of its own (plan 3, section 6.6). Knows no plain `EXPUNGE` and no `CLOSE`: they would
 * erase what other clients have marked.
 */
export class ImapWriter {
  /** `idleMs`: how long the server may be silent, if that is not the usual time. */
  readonly #open: (idleMs?: number) => Promise<ImapConnection>;
  readonly #baseMs: number | undefined;
  readonly #connections: ImapConnection[] = [];

  constructor(open: (idleMs?: number) => Promise<ImapConnection>, baseMs?: number) { this.#open = open; this.#baseMs = baseMs; }

  label(target: ImapTarget, label: string, dispatch: Dispatch): Promise<ActionResult> {
    if (!KEYWORD.test(label)) throw new MailtrixError('invalid_input', 'a label has 1 to 64 letters, digits, "_", "-" or "."');
    return this.#change(target, dispatch, async (place, go) => {
      const known = (flags: ReadonlySet<string>) => [...flags].some((flag) => flag.toLowerCase() === label.toLowerCase());
      if (known(place.flags)) return 'already';
      if (!place.permanentFlags.has('\\*') && !known(place.permanentFlags)) throw new MailtrixError('unsupported', 'this mailbox does not permit new keywords');
      await go();
      await firstChange(() => command(place.client, 'UID STORE', [uidSet(place.uid), atom('+FLAGS'), [atom(label)]]));
      return 'done';
    });
  }

  /** To a folder that somebody has named. The server is asked about it before the first change. */
  moveTo(target: ImapTarget, refusedFolders: readonly string[], dispatch: Dispatch): Promise<ActionResult> {
    return this.move(target, dispatch, async (connection) => { await checkDestination(connection, target.destination!, refusedFolders); });
  }

  move(target: ImapTarget, dispatch: Dispatch, prepare?: (connection: ImapConnection) => Promise<void>): Promise<ActionResult> {
    const { destination } = target;
    if (destination === null) throw new MailtrixError('mailbox_missing', 'the folder for this action is not known');
    return this.#change(target, dispatch, async (place, go) => {
      const { client, uid } = place;
      const [move, uidPlus] = [client.capabilities.has('MOVE'), client.capabilities.has('UIDPLUS')];
      if (!move && !uidPlus) throw new MailtrixError('unsupported', 'the server can neither move a message nor erase a single one');
      const folder = mailboxName(client, destination);
      await go();
      if (move) { await firstChange(() => command(client, 'UID MOVE', [uidSet(uid), folder])); return 'done'; }
      await firstChange(() => command(client, 'UID COPY', [uidSet(uid), folder]));
      await laterChange(async () => {
        await command(client, 'UID STORE', [uidSet(uid), atom('+FLAGS.SILENT'), [atom(DELETED)]]);
        await command(client, 'UID EXPUNGE', [uidSet(uid)]);
      });
      return 'done';
    }, prepare);
  }

  erase(target: ImapTarget, dispatch: Dispatch): Promise<ActionResult> {
    return this.#change(target, dispatch, async ({ client, uid, flags }, go) => {
      if (!client.capabilities.has('UIDPLUS')) throw new MailtrixError('unsupported', 'the server cannot erase a single message');
      const marked = flags.has(DELETED.toLowerCase());
      await go();
      if (!marked) await firstChange(() => command(client, 'UID STORE', [uidSet(uid), atom('+FLAGS.SILENT'), [atom(DELETED)]]));
      try {
        await command(client, 'UID EXPUNGE', [uidSet(uid)]);
      } catch (error) {
        if (!(error instanceof CommandRefused) || error.effect) throw unclear();
        // The refusal is certain only when the message is there again as it was.
        const now = await laterChange(async () => {
          if (!marked) await command(client, 'UID STORE', [uidSet(uid), atom('-FLAGS.SILENT'), [atom(DELETED)]]);
          return readFlags(client, uid);
        });
        if (now?.has(DELETED.toLowerCase()) !== marked) throw unclear();
        throw refusal(error);
      }
      return 'done';
    });
  }

  /** Stores the message once. The folder is never created. */
  async append(folder: string | null, message: Uint8Array, flag: '\\Draft' | '\\Seen', dispatch: Dispatch): Promise<void> {
    if (folder === null) throw new MailtrixError('mailbox_missing', 'the folder for this message is not known');
    const { client } = await this.#connect(transferTime(message.length, this.#baseMs));
    const limit = client.capabilities.get('APPENDLIMIT');
    if (typeof limit === 'number' && message.length > limit) throw tooLarge();
    await dispatch();
    await firstChange(() => command(client, 'APPEND', [mailboxName(client, folder), [atom(flag)], literal(message)]));
  }

  async close(): Promise<void> {
    await Promise.all(this.#connections.splice(0).map(({ client }) => closeConnection(client)));
  }

  async #connect(idleMs?: number): Promise<ImapConnection> {
    const connection = await this.#open(idleMs);
    this.#connections.push(connection);
    return connection;
  }

  /** Goes through the places of the message in their order. Every place is dispatched on its own. */
  async #change({ locations, destination }: ImapTarget, dispatch: Dispatch, change: Change, prepare?: (connection: ImapConnection) => Promise<void>): Promise<ActionResult> {
    if (locations.length === 0) return 'already_done';
    const connection = await this.#connect();
    await prepare?.(connection);
    const { client } = connection;
    const seen = { done: 0, already: 0, gone: 0 };
    try {
      for (const { mailbox, uidValidity, uid } of locations) {
        if (destination !== null && isSameMailbox(client, mailbox, destination)) { seen.already += 1; continue; }
        const place = await openPlace(connection, mailbox, uidValidity, uid);
        seen[place ? await change(place, dispatch) : 'gone'] += 1;
      }
    } catch (error) {
      if (seen.done > 0) throw new PartialChange();
      throw error;
    }
    if (seen.done > 0) { if (seen.gone > 0) throw new PartialChange(); return 'done'; }
    return seen.already > 0 ? 'already_done' : 'gone';
  }
}

/** Null when the message is not at this place any more. Changes nothing. */
async function openPlace({ client, connectionError }: ImapConnection, mailbox: string, uidValidity: string, uid: number): Promise<Place | null> {
  try {
    const box = await client.mailboxOpen(mailbox, { readOnly: false });
    if (String(box.uidValidity) !== uidValidity) return null;
    const flags = await readFlags(client, uid);
    return flags && { client, uid, flags, permanentFlags: new Set(box.permanentFlags || []) };
  } catch (caught) {
    if (caught instanceof CommandRefused) throw refusal(caught);
    const error = toSafeError(caught, connectionError());
    if (error.code === 'mailbox_missing') return null;
    throw error;
  }
}

/** In lower case. Null when the mailbox has no message with this UID. */
async function readFlags(client: ImapFlow, uid: number): Promise<Set<string> | null> {
  let found: Set<string> | null = null;
  await command(client, 'UID FETCH', [uidSet(uid), [atom('UID'), atom('FLAGS')]], (row) => {
    const { uid: of, flags } = readRow(row);
    if (of === uid && flags) found = new Set(flags.map((flag) => flag.toLowerCase()));
  });
  return found;
}

function readRow({ attributes }: ImapResponse): { uid: number | null; flags: string[] | null } {
  const items = attributes?.find((item) => Array.isArray(item));
  let [uid, flags]: [number | null, string[] | null] = [null, null];
  if (Array.isArray(items)) for (let i = 0; i + 1 < items.length; i += 2) {
    const [name, value] = [items[i], items[i + 1]];
    if (typeof name?.value !== 'string') continue;
    if (name.value.toUpperCase() === 'UID' && typeof value?.value === 'string') uid = Number(value.value);
    if (name.value.toUpperCase() === 'FLAGS' && Array.isArray(value)) flags = value.flatMap((flag) => (typeof flag?.value === 'string' ? [flag.value] : []));
  }
  return { uid, flags };
}

const unclear = () => new MailtrixError('outcome_unknown', 'the server may have changed the message');

/** The first command that can change something. Its tagged refusal is certain, unless the server has reported an effect before it. */
async function firstChange(send: () => Promise<void>): Promise<void> {
  try { await send(); } catch (error) {
    throw error instanceof CommandRefused && !error.effect ? refusal(error) : unclear();
  }
}
/** Something is changed already, so every failure leaves it halfway. */
async function laterChange<T>(send: () => Promise<T>): Promise<T> {
  try { return await send(); } catch { throw unclear(); }
}

const tooLarge = () => new MailtrixError('message_too_large', 'the message is larger than the server allows');

function refusal({ code }: CommandRefused): MailtrixError {
  if (code === 'TRYCREATE' || code === 'NONEXISTENT') return new MailtrixError('mailbox_missing', 'the server does not have this mailbox');
  if (code === 'THROTTLED' || code === 'LIMIT') return new MailtrixError('rate_limited', 'the server asks to wait');
  if (code === 'TOOBIG') return tooLarge();
  return new MailtrixError('protocol_error', 'the server refused the change');
}
