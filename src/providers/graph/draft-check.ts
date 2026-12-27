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
}

/** Somebody has changed, sent or removed the draft. It is not the writer's any more. */
export class DraftChanged extends MailtrixError { constructor() { super('conflict', 'the message was changed in the mailbox while its files were added'); } }

/**
 * Throws unless the draft in the mailbox is what the writer has put there: sender, recipients of each field and subject as
 * approved, the body as Exchange has rewritten it at the start, and exactly the files whose ids the writer got as answers.
 * A file that was added by a request without a clear answer counts as somebody else's: nothing tells the two apart.
 */
export async function assertUnchanged(read: ApiClient, { made, files }: OwnDraft, approved: OutgoingMessage): Promise<void> {
  const url = `${API}/messages/${encodeURIComponent(made.id)}`;
  try {
    const [now, there] = await Promise.all([read.json(`${url}?$select=${FIELDS}`, draftMessage).then(({ data }) => data), filesOf(read, url, made.id)]);
    const isMessageSame = now.isDraft && now.id === made.id && (now.subject ?? '') === approved.subject
      && address(now.from) === approved.from.toLowerCase() && address(now.sender) === address(made.sender)
      && same(addresses(now.toRecipients), approved.parts.to.map(lower)) && same(addresses(now.ccRecipients), approved.parts.cc.map(lower)) && addresses(now.bccRecipients).length === 0
      && now.body.contentType === made.body.contentType && now.body.content === made.body.content;
    // With one id for two files nobody can tell which of them are there.
    const areFilesSame = new Set(files.map((file) => file.id)).size === files.length && same(there.map(asKey), files.map(asKey));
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
const lower = (one: string) => one.toLowerCase();
const asKey = ({ id, name }: OwnDraft['files'][number]) => JSON.stringify([id, name]);
/** One to one, in any order. */
function same(found: readonly string[], expected: readonly string[]): boolean {
  const wanted = expected.toSorted();
  return found.length === wanted.length && found.toSorted().every((one, index) => one === wanted[index]);
}
