import { GMAIL_API } from '../../domain/contracts/oauth.ts';
import type { WritePolicy } from '../../domain/contracts/writes.ts';
import type { RemoteTarget } from '../../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { ActionResult, Dispatch, MailWriter, OutgoingMessage } from '../../domain/ports.ts';
import { createApiClient, type ApiDeps } from '../api-client.ts';
import { createWriteClient, isRefused } from '../write-client.ts';
import { GMAIL } from './errors.ts';
import { labelList, mailboxesOf, message } from './schema.ts';

const API = `${GMAIL_API}/gmail/v1/users/me`;
/** Quota units (plan 3, section 3). */
const COST = { get: 20, modify: 5, trash: 20, draft: 10, send: 100 };

export function createGmailWriter(deps: ApiDeps, policy: WritePolicy): MailWriter {
  const read = createApiClient(GMAIL, deps);
  const write = createWriteClient(GMAIL, policy, deps);
  const post = (path: string, body: object, cost: number, dispatch: Dispatch) =>
    write({ method: 'POST', url: `${API}/${path}`, body: JSON.stringify(body), contentType: 'application/json', cost }, dispatch);

  /** Reads the message first: one that is as wanted needs no change, and one that was moved since the decision gets none. */
  const change = async (target: RemoteTarget, isDone: (labels: ReadonlySet<string>) => boolean, act: (path: string) => Promise<void>): Promise<ActionResult> => {
    if (target.provider !== 'gmail') throw new MailtrixError('invalid_input', 'the message belongs to another provider');
    const path = `messages/${encodeURIComponent(target.id)}`;
    try {
      const { data } = await read.json(`${API}/${path}?format=minimal`, message, { cost: COST.get });
      if (isDone(new Set(data.labelIds))) return 'already_done';
      if (!mailboxesOf(data.labelIds).some((label) => target.places.includes(label))) return 'gone';
      await act(path);
      return 'done';
    } catch (error) {
      if (isRefused(error, 404)) return 'gone';
      throw error;
    }
  };
  const modify = (target: RemoteTarget, add: string[], remove: string[], dispatch: Dispatch) => change(
    target, (labels) => add.every((label) => labels.has(label)) && !remove.some((label) => labels.has(label)),
    (path) => post(`${path}/modify`, { ...(add.length > 0 ? { addLabelIds: add } : {}), ...(remove.length > 0 ? { removeLabelIds: remove } : {}) }, COST.modify, dispatch),
  );

  return {
    async applyLabel(target, label, dispatch) {
      const { labels } = (await read.json(`${API}/labels`, labelList)).data;
      const found = labels.find(({ id }) => id === label) ?? labels.find(({ name }) => name === label);
      if (!found) throw new MailtrixError('not_found', 'Gmail has no label with this name');
      // A system label is a folder in disguise: applying it would move the mail.
      if (found.type !== 'user') throw new MailtrixError('invalid_input', 'this is a system label of Gmail');
      return modify(target, [found.id], [], dispatch);
    },
    archive: (target, dispatch) => modify(target, [], ['INBOX'], dispatch),
    quarantine: (target, dispatch) => modify(target, ['SPAM'], ['INBOX'], dispatch),
    trash: (target, dispatch) => change(target, (labels) => labels.has('TRASH'), (path) => post(`${path}/trash`, {}, COST.trash, dispatch)),
    erase: () => Promise.reject(new MailtrixError('unsupported', 'Gmail offers only the trash with the permissions that Mailtrix asks for')),
    saveDraft: (outgoing, dispatch) => post('drafts', { message: raw(outgoing) }, COST.draft, dispatch),
    async send(outgoing, dispatch) {
      await post('messages/send', raw(outgoing), COST.send, dispatch);
      return { refusedRecipients: [], sentCopy: 'provider' };
    },
    close: async () => {},
  };
}

const raw = ({ mime, thread }: OutgoingMessage) => ({ raw: Buffer.from(mime).toString('base64url'), ...(thread === null ? {} : { threadId: thread }) });
