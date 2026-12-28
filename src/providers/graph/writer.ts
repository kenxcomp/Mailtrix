import { LIMITS } from '../../domain/contracts/limits.ts';
import type { RemoteTarget } from '../../domain/contracts/write-schemas.ts';
import type { WritePolicy } from '../../domain/contracts/writes.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { isMoved } from '../../domain/place.ts';
import type { ActionResult, Dispatch, MailWriter, OutgoingMessage } from '../../domain/ports.ts';
import { ApiRefusal, createApiClient, type ApiDeps } from '../api-client.ts';
import { createWriteClient, isRefused } from '../write-client.ts';
import { GRAPH } from './errors.ts';
import { readId } from './folders.ts';
import { API } from './links.ts';
import { createLargeMessages } from './own-draft.ts';
import { categorized, placed } from './schema.ts';

export function createGraphWriter(deps: ApiDeps, policy: WritePolicy): MailWriter {
  const read = createApiClient(GRAPH, deps);
  const write = createWriteClient(GRAPH, policy, deps);
  const large = createLargeMessages(deps, policy);
  const post = (url: string, body: string, contentType: 'application/json' | 'text/plain', dispatch: Dispatch) => write({ method: 'POST', url, body, contentType }, dispatch);

  /** `hasLeft` tells whether a message that is in this folder now was moved since the decision. Then nothing may be changed. */
  const change = async (target: RemoteTarget, act: (url: string, hasLeft: (folderId: string) => boolean) => Promise<ActionResult>): Promise<ActionResult> => {
    if (target.provider !== 'outlook') throw new MailtrixError('invalid_input', 'the message belongs to another provider');
    try {
      return await act(`${API}/messages/${encodeURIComponent(target.id)}`, (folderId) => isMoved(target, { ...target, places: [folderId] }));
    } catch (error) {
      if (isRefused(error, 404)) return 'gone';
      throw error;
    }
  };
  /** The name of the folder is one that Microsoft defines. Whether the mailbox has it is known before anything is moved. */
  const move = (name: 'archive' | 'junkemail' | 'deleteditems') => (target: RemoteTarget, dispatch: Dispatch) => change(target, async (url, hasLeft) => {
    const { parentFolderId } = (await read.json(`${url}?$select=parentFolderId`, placed)).data;
    const destination = await readId(read, name).catch((error: unknown) => {
      throw isRefused(error, 404) ? new MailtrixError('mailbox_missing', 'the mailbox has no folder for this action') : error;
    });
    if (parentFolderId === destination) return 'already_done';
    if (hasLeft(parentFolderId)) return 'gone';
    await post(`${url}/move`, JSON.stringify({ destinationId: name }), 'application/json', dispatch);
    return 'done';
  });

  return {
    /** The list of categories is written as a whole, so it must be the one that was read. */
    applyLabel: (target, label, dispatch) => change(target, async (url, hasLeft) => {
      for (let attempt = 1; ; attempt += 1) {
        const { categories, parentFolderId, '@odata.etag': etag } = (await read.json(`${url}?$select=categories,parentFolderId`, categorized)).data;
        if (hasLeft(parentFolderId)) return 'gone';
        if (categories.some((category) => category.toLowerCase() === label.toLowerCase())) return 'already_done';
        try {
          await write({ method: 'PATCH', url, body: JSON.stringify({ categories: [...categories, label] }), contentType: 'application/json', headers: { 'if-match': etag } }, dispatch);
          return 'done';
        } catch (error) {
          if (!(error instanceof ApiRefusal) || error.status !== 412) throw error;
          if (attempt === 2) throw new MailtrixError('conflict', 'the message keeps changing');
        }
      }
    }),
    archive: move('archive'), quarantine: move('junkemail'), trash: move('deleteditems'),
    move: () => Promise.reject(new MailtrixError('unsupported', 'moving to a folder works only for IMAP accounts')),
    erase: (target, dispatch) => change(target, async (url, hasLeft) => {
      if (hasLeft((await read.json(`${url}?$select=parentFolderId`, placed)).data.parentFolderId)) return 'gone';
      await post(`${url}/permanentDelete`, '', 'application/json', dispatch);
      return 'done';
    }),
    async saveDraft(message, dispatch) {
      if (fitsOneRequest(message)) await post(`${API}/messages`, Buffer.from(message.mime).toString('base64'), 'text/plain', dispatch);
      else await large.save(message, dispatch);
    },
    async send(message, dispatch) {
      if (fitsOneRequest(message)) await post(`${API}/sendMail`, Buffer.from(message.mime).toString('base64'), 'text/plain', dispatch);
      else await large.send(message, dispatch);
      return { refusedRecipients: [], sentCopy: 'provider' };
    },
    close: async () => {},
  };
}

/** The size as it travels, in base64. */
const fitsOneRequest = ({ mime }: OutgoingMessage) => Math.ceil(mime.byteLength / 3) * 4 <= LIMITS.graphInlineMaxBytes;
