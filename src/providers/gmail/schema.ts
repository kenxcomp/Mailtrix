import { z } from 'zod';

const id = z.string().min(1);

export const profile = z.object({ emailAddress: id, historyId: id });
export const labelList = z.object({ labels: z.array(z.object({ id, name: z.string(), type: z.string().optional() })).default([]) });
export const messageList = z.object({ messages: z.array(z.object({ id })).default([]), nextPageToken: id.optional() });

const named = z.array(z.object({ id })).default([]);
const changed = z.array(z.object({ message: z.object({ id }) })).default([]);
/** `messages` should name everything, but only the lists for each kind of change are documented as complete. */
export const historyList = z.object({
  history: z.array(z.object({ messages: named, messagesAdded: changed, messagesDeleted: changed, labelsAdded: changed, labelsRemoved: changed })).default([]),
  nextPageToken: id.optional(), historyId: id,
});

/** Without any label the field is missing, so it is no sign of a sparse answer. */
export const message = z.object({
  threadId: id.optional(), labelIds: z.array(z.string()).default([]), internalDate: z.string().regex(/^\d{1,15}$/).optional(), sizeEstimate: z.number().int().nonnegative().optional(),
});
/** Mail with one of these is in no mailbox, and none of them can be tracked. */
export const EXCLUDED = new Set(['TRASH', 'SPAM', 'DRAFT']);
/** The labels under which the message counts as being in a mailbox. */
export const mailboxesOf = (labelIds: string[]): string[] => (labelIds.some((label) => EXCLUDED.has(label)) ? [] : labelIds);
export const MESSAGE_FIELDS = 'id,threadId,labelIds,internalDate,sizeEstimate';
