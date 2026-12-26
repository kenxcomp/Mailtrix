import { z } from 'zod';

const id = z.string().min(1);

export const folder = z.object({ id });
export const folderList = z.object({ value: z.array(z.object({ id, displayName: z.string().default('') })), '@odata.nextLink': id.optional() });
export type FolderList = z.infer<typeof folderList>;

/** Every field but the id may be missing: a change may carry only what changed. */
export const message = z.object({
  id, '@removed': z.unknown().optional(), conversationId: z.string().nullish(), receivedDateTime: z.iso.datetime({ offset: true }).optional(),
  isRead: z.boolean().optional(), isDraft: z.boolean().optional(), parentFolderId: id.optional(), flag: z.object({ flagStatus: z.string().optional() }).nullish(),
});
export type GraphMessage = z.infer<typeof message>;
export const MESSAGE_FIELDS = 'id,conversationId,receivedDateTime,isRead,isDraft,parentFolderId,flag';

export const deltaPage = z.object({ value: z.array(message), '@odata.nextLink': id.optional(), '@odata.deltaLink': id.optional() });
export const placed = z.object({ parentFolderId: id });
/** What a change of the categories has to know. */
export const categorized = placed.extend({ categories: z.array(z.string()).default([]), '@odata.etag': id });
