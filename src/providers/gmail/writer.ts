import { LIMITS } from '../../domain/contracts/limits.ts';
import { GMAIL_API } from '../../domain/contracts/oauth.ts';
import type { WritePolicy } from '../../domain/contracts/writes.ts';
import type { RemoteTarget } from '../../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { isMoved } from '../../domain/place.ts';
import type { ActionResult, Dispatch, MailWriter, OutgoingMessage } from '../../domain/ports.ts';
import { createApiClient, type ApiDeps } from '../api-client.ts';
import { createWriteClient, isRefused } from '../write-client.ts';
import { GMAIL } from './errors.ts';
import { labelList, mailboxesOf, message } from './schema.ts';
import { multipartUpload } from './upload.ts';

const PATH = '/gmail/v1/users/me';
const API = `${GMAIL_API}${PATH}`;
/** Quota units (plan 3, section 3). */
const COST = { get: 20, modify: 5, trash: 20, draft: 10, send: 100 };

export function createGmailWriter(deps: ApiDeps, policy: WritePolicy): MailWriter {
  const read = createApiClient(GMAIL, deps);
  const write = createWriteClient(GMAIL, policy, deps);
  const post = (path: string, body: object, cost: number, dispatch: Dispatch) =>
    write({ method: 'POST', url: `${API}/${path}`, body: JSON.stringify(body), contentType: 'application/json', cost }, dispatch);
  /** `resource` puts the message, or what is known of it, into the resource of the request. */
  const deliver = async (path: string, { mime, thread }: OutgoingMessage, resource: (message: object) => object, cost: number, dispatch: Dispatch): Promise<void> => {
    const threaded = thread === null ? {} : { threadId: thread };
    if (mime.byteLength <= LIMITS.gmailInlineMaxBytes) await post(path, resource({ raw: Buffer.from(mime).toString('base64url'), ...threaded }), cost, dispatch);
    else await write({ method: 'POST', url: `${GMAIL_API}/upload${PATH}/${path}?uploadType=multipart`, ...multipartUpload(resource(threaded), mime), cost }, dispatch);
  };

  /** Reads the message first: one that has arrived where it should go needs no change, and one that was moved elsewhere since the decision gets none. */
  const change = async (
    target: RemoteTarget, hasArrived: (labels: ReadonlySet<string>) => boolean, act: (path: string, labels: ReadonlySet<string>) => Promise<ActionResult>,
  ): Promise<ActionResult> => {
    if (target.provider !== 'gmail') throw new MailtrixError('invalid_input', 'the message belongs to another provider');
    const path = `messages/${encodeURIComponent(target.id)}`;
    try {
      const { data } = await read.json(`${API}/${path}?format=minimal`, message, { cost: COST.get });
      const labels = new Set(data.labelIds);
      if (hasArrived(labels)) return 'already_done';
      const places = mailboxesOf(data.labelIds);
      if (isMoved(target, { ...target, places, inbox: places.includes('INBOX') })) return 'gone';
      return await act(path, labels);
    } catch (error) {
      if (isRefused(error, 404)) return 'gone';
      throw error;
    }
  };
  const modify = async (path: string, labels: { addLabelIds?: string[]; removeLabelIds?: string[] }, dispatch: Dispatch): Promise<ActionResult> => {
    await post(`${path}/modify`, labels, COST.modify, dispatch);
    return 'done';
  };

  return {
    async applyLabel(target, label, dispatch) {
      const { labels } = (await read.json(`${API}/labels`, labelList)).data;
      const found = labels.find(({ id }) => id === label) ?? labels.find(({ name }) => name === label);
      if (!found) throw new MailtrixError('not_found', 'Gmail has no label with this name');
      // A system label is a folder in disguise: applying it would move the mail.
      if (found.type !== 'user') throw new MailtrixError('invalid_input', 'this is a system label of Gmail');
      return change(target, () => false, async (path, has) => (has.has(found.id) ? 'already_done' : modify(path, { addLabelIds: [found.id] }, dispatch)));
    },
    archive: (target, dispatch) => change(target, (labels) => !['INBOX', 'SPAM', 'TRASH'].some((label) => labels.has(label)), (path) => modify(path, { removeLabelIds: ['INBOX'] }, dispatch)),
    quarantine: (target, dispatch) => change(target, (labels) => labels.has('SPAM') && !labels.has('INBOX'), (path) => modify(path, { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] }, dispatch)),
    trash: (target, dispatch) => change(target, (labels) => labels.has('TRASH'), async (path) => {
      await post(`${path}/trash`, {}, COST.trash, dispatch);
      return 'done';
    }),
    move: () => Promise.reject(new MailtrixError('unsupported', 'Gmail has labels instead of folders')),
    erase: () => Promise.reject(new MailtrixError('unsupported', 'Gmail offers only the trash with the permissions that Mailtrix asks for')),
    saveDraft: (outgoing, dispatch) => deliver('drafts', outgoing, (message) => ({ message }), COST.draft, dispatch),
    async send(outgoing, dispatch) {
      await deliver('messages/send', outgoing, (message) => message, COST.send, dispatch);
      return { refusedRecipients: [], sentCopy: 'provider' };
    },
    close: async () => {},
  };
}
