import { z } from 'zod';
import { LIMITS } from '../../domain/contracts/limits.ts';
import type { WritePolicy } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { AccessTokens, Dispatch, HttpResponse, MessageDispatch, OutgoingMessage } from '../../domain/ports.ts';
import type { Secret } from '../../domain/secret.ts';
import { ApiRefusal, createApiClient, type ApiDeps } from '../api-client.ts';
import { createWriteClient, isRefused, UnclearAnswer } from '../write-client.ts';
import { assertUnchanged, DraftChanged, draftMessage, type OwnDraft } from './draft-check.ts';
import { GRAPH } from './errors.ts';
import { API } from './links.ts';
import { uploadPieces } from './upload-session.ts';

/** How long the clean-up may take, and how long after the operation was stopped. The executor waits 2 seconds then. */
const DISCARD_MS = 15_000;
const LAST_WORD_MS = 1_700;

type OutgoingFile = OutgoingMessage['parts']['files'][number];
const attachment = z.object({ id: z.string().min(1) });

/** A message that is too large for one request to Graph: made as a draft without its files, which are added one by one (plan 4A, section 6.9). */
export interface LargeMessages {
  send(message: OutgoingMessage, dispatch: MessageDispatch): Promise<void>;
  save(message: OutgoingMessage, dispatch: MessageDispatch): Promise<void>;
}

export function createLargeMessages(deps: ApiDeps, policy: WritePolicy): LargeMessages {
  /** Ids from the answers to this writer's own `POST /messages`. */
  const own = new Set<string>();
  const tokens = remembering(deps.tokens);
  const connect = (signal: AbortSignal, from: AccessTokens) => ({ read: createApiClient(GRAPH, { ...deps, signal, tokens: from }), write: createWriteClient(GRAPH, policy, { ...deps, signal, tokens: from }, own) });
  const { read, write } = connect(deps.signal, tokens);
  const pathOf = (draft: OwnDraft) => `${API}/messages/${encodeURIComponent(draft.made.id)}`;

  const create = async ({ parts }: OutgoingMessage, gate: Dispatch, unclear: 'network_error' | 'outcome_unknown'): Promise<OwnDraft> => {
    const response = await write({ method: 'POST', url: `${API}/messages`, body: Buffer.from(parts.mime).toString('base64'), contentType: 'text/plain', unclear }, gate);
    const made = parsed(response, draftMessage);
    own.add(made.id);
    return { made, files: [], uncertain: null };
  };

  const post = (draft: OwnDraft, path: string, body: object, gate: Dispatch) =>
    write({ method: 'POST', url: `${pathOf(draft)}/${path}`, body: JSON.stringify(body), contentType: 'application/json', unclear: 'network_error' }, gate);
  const inOneRequest = async (draft: OwnDraft, { file, bytes }: OutgoingFile, gate: Dispatch): Promise<string> => {
    const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    return parsed(await post(draft, 'attachments', { '@odata.type': '#microsoft.graph.fileAttachment', name: file.filename, contentType: file.mime_type, contentBytes: content }, gate), attachment).id;
  };
  const inPieces = async (draft: OwnDraft, { file, bytes }: OutgoingFile, gate: Dispatch): Promise<string> => {
    const item = { attachmentType: 'file', name: file.filename, contentType: file.mime_type, size: bytes.byteLength };
    return uploadPieces(deps, await post(draft, 'attachments/createUploadSession', { AttachmentItem: item }, gate), bytes, gate);
  };
  const attach = async (draft: OwnDraft, files: readonly OutgoingFile[], gate: Dispatch): Promise<void> => {
    for (const one of files) {
      const [first, other] = one.bytes.byteLength < LIMITS.graphInlineMaxBytes ? [inOneRequest, inPieces] : [inPieces, inOneRequest];
      draft.uncertain = one.file.filename;
      const id = await first(draft, one, gate).catch((error: unknown) => {
        if (isSizeRefused(error)) return other(draft, one, gate);
        throw error;
      }).catch((error: unknown) => {
        // After a certain refusal the file is not there. One with its name is from somebody else.
        if (!(error instanceof UnclearAnswer)) draft.uncertain = null;
        throw error;
      });
      draft.files.push({ id, name: one.file.filename });
      draft.uncertain = null;
    }
  };

  /** Deletes the draft if it is still as the writer has left it. Whether it is gone for certain. */
  const discard = async (draft: OwnDraft, message: OutgoingMessage, dispatch: MessageDispatch): Promise<boolean> => {
    const { signal, end } = lastWord(deps.signal);
    const late = connect(signal, tokens.last);
    try {
      // Also before anything is read: the account may be gone.
      await dispatch.release();
      await late.write({ method: 'DELETE', url: pathOf(draft), unclear: 'network_error' }, async () => {
        await assertUnchanged(late.read, draft, message);
        await dispatch.release();
      });
      return true;
    } catch {
      // It stays in the mailbox. The error that led here is the one to report.
      return false;
    } finally {
      end();
    }
  };

  return {
    async send(message, dispatch) {
      const draft = await create(message, () => dispatch.prepare(), 'network_error');
      try {
        await attach(draft, message.parts.files, () => dispatch.prepare());
        // As late as possible: Graph cannot send only a certain revision.
        await write({ method: 'POST', url: `${pathOf(draft)}/send`, body: '', contentType: 'application/json' }, async () => { await assertUnchanged(read, draft, message); await dispatch(); });
      } catch (error) {
        const mayBeSent = error instanceof MailtrixError && error.code === 'outcome_unknown';
        if (!mayBeSent && !(error instanceof DraftChanged)) await discard(draft, message, dispatch);
        throw error;
      }
    },
    async save(message, dispatch) {
      let draft: OwnDraft;
      try {
        draft = await create(message, dispatch, 'outcome_unknown');
      } catch (error) {
        throw error instanceof UnreadableAnswer ? unclearSave() : error;
      }
      try {
        await attach(draft, message.parts.files, dispatch);
      } catch (error) {
        // A draft without all of its files is no result, and one that may be there must not be made twice.
        throw (await discard(draft, message, dispatch)) ? error : unclearSave();
      }
    },
  };
}

/**
 * A lowered policy ends the operation and gives the account a new generation, for which the token source gives this writer
 * nothing any more. Its last token is still good for the clean-up, which asks `release()` whether it may happen at all.
 */
function remembering(source: AccessTokens): AccessTokens & { last: AccessTokens } {
  let token: Secret | null = null;
  const keep = async (next: Promise<Secret>) => (token = await next);
  const replace: AccessTokens['replace'] = (rejected, signal) => keep(source.replace(rejected, signal));
  const get: AccessTokens['get'] = (signal) => keep(source.get(signal));
  return { get, replace, last: { get: async (signal) => token ?? get(signal), replace } };
}

const unclearSave = () => new MailtrixError('outcome_unknown', 'an incomplete draft may be in the mailbox');

/** The request was carried out, but nobody can tell what it has made. */
class UnreadableAnswer extends UnclearAnswer { constructor() { super('protocol_error', 'Microsoft Graph gave an unexpected answer'); } }

function parsed<T>({ body }: HttpResponse, schema: z.ZodType<T>): T {
  let value: unknown;
  try { value = JSON.parse(body); } catch { value = null; }
  const { data } = schema.safeParse(value);
  if (data === undefined) throw new UnreadableAnswer();
  return data;
}

const isSizeRefused = (error: unknown) => isRefused(error, 413) || (error instanceof ApiRefusal && /^ErrorAttachmentSize/i.test(error.reason ?? ''));

/** Lives longer than the operation, but only a little once that was stopped. */
function lastWord(operation: AbortSignal): { signal: AbortSignal; end: () => void } {
  const control = new AbortController();
  const timers = [setTimeout(() => control.abort(), DISCARD_MS)];
  const stopped = () => { timers.push(setTimeout(() => control.abort(), LAST_WORD_MS)); };
  if (operation.aborted) stopped();
  else operation.addEventListener('abort', stopped, { once: true });
  return { signal: control.signal, end() { operation.removeEventListener('abort', stopped); timers.forEach(clearTimeout); } };
}
