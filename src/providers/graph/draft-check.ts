import { z } from 'zod';
import { MailtrixError } from '../../domain/errors.ts';
import type { OutgoingMessage } from '../../domain/ports.ts';
import type { ApiClient } from '../api-client.ts';
import { isRefused } from '../write-client.ts';
import { API, checkedLink } from './links.ts';

const id = z.string().min(1);
const person = z.object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() }).nullish();
const people = z.array(person).nullish();
/** What Graph shows of a message that is not sent yet, as far as a change of it would matter. */
export const draftMessage = z.object({
  id, isDraft: z.boolean(), subject: z.string().nullish(), body: z.object({ contentType: z.string(), content: z.string() }),
  from: person, sender: person, toRecipients: people, ccRecipients: people, bccRecipients: people,
});
type DraftMessage = z.infer<typeof draftMessage>;
const FIELDS = Object.keys(draftMessage.shape).join(',');
const fileList = z.object({ value: z.array(z.object({ id, name: z.string().nullish() })), '@odata.nextLink': id.optional() });
/** Far more than a message can have here. */
const MAX_PAGES = 50;

/** A message that this writer has made in the mailbox. */
export interface OwnDraft {
  /** As Graph gave it back right after it was made. */
  made: DraftMessage;
  files: { id: string; name: string }[];
  /** The file whose request had no clear answer. It may be there or not. */
  uncertain: string | null;
}

/** Somebody has changed, sent or removed the draft. It is not the writer's any more. */
export class DraftChanged extends MailtrixError { constructor() { super('conflict', 'the message was changed in the mailbox while its files were added'); } }

/**
 * Throws unless the draft in the mailbox is what the writer has put there: sender, recipients and subject as approved, the
 * body as Exchange has rewritten it at the start, and exactly the files that were added.
 */
export async function assertUnchanged(read: ApiClient, { made, files, uncertain }: OwnDraft, approved: OutgoingMessage): Promise<void> {
  const url = `${API}/messages/${encodeURIComponent(made.id)}`;
  try {
    const [now, there] = await Promise.all([read.json(`${url}?$select=${FIELDS}`, draftMessage).then(({ data }) => data), filesOf(read, url, made.id)]);
    const fields = [now.toRecipients, now.ccRecipients, now.bccRecipients].map(addresses);
    const isMessageSame = now.isDraft && now.id === made.id && (now.subject ?? '') === approved.subject
      && address(now.from) === approved.from.toLowerCase() && address(now.sender) === address(made.sender) && same(fields.flat(), approved.recipients.map((one) => one.toLowerCase()))
      && [made.toRecipients, made.ccRecipients, made.bccRecipients].every((list, index) => same(addresses(list), fields[index]!))
      && now.body.contentType === made.body.contentType && now.body.content === made.body.content;
    const added = there.filter((file) => !files.some((own) => own.id === file.id && own.name === file.name));
    const areFilesSame = there.length - added.length === files.length && (added.length === 0 || (added.length === 1 && uncertain !== null && added[0]!.name === uncertain));
    if (!isMessageSame || !areFilesSame) throw new DraftChanged();
  } catch (error) {
    throw isRefused(error, 404) ? new DraftChanged() : error;
  }
}

async function filesOf(read: ApiClient, url: string, messageId: string): Promise<{ id: string; name: string }[]> {
  const found: { id: string; name: string }[] = [];
  let next: string | undefined = `${url}/attachments?$select=id,name`;
  for (let page = 0; next !== undefined; page += 1) {
    if (page === MAX_PAGES) throw new DraftChanged();
    const { data }: { data: z.infer<typeof fileList> } = await read.json(next, fileList);
    found.push(...data.value.map((file) => ({ id: file.id, name: file.name ?? '' })));
    next = data['@odata.nextLink'] === undefined ? undefined : checkedLink(data['@odata.nextLink'], ['graph.attachments'], messageId);
  }
  return found;
}

const address = (one: z.infer<typeof person>) => one?.emailAddress?.address?.toLowerCase() ?? '';
const addresses = (list: z.infer<typeof people>) => (list ?? []).map(address);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
