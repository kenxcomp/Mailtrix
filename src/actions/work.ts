import { z } from 'zod';
import { isCleanMessage, type RequestContent } from '../approval/content.ts';
import {
  kenotexContentSchema, messageContentSchema, recipientSchema, remoteTargetSchema, type KenotexContent, type MessageContent, type Recipient, type RemoteTarget,
} from '../domain/contracts/write-schemas.ts';
import type { Operation } from '../storage/operations.ts';

/** `content` is that of a request or of a draft that is saved. `folder` is the Sent or the Drafts folder, for IMAP. */
export interface MessageWork { content: Omit<MessageContent, 'warnings'>; recipients: Recipient[]; subject: string; folder: string | null }
/** What an operation does, whoever decided about it. */
export type Work =
  | ({ kind: 'send' | 'forward' | 'save_draft' } & MessageWork)
  | { kind: 'label'; target: RemoteTarget; label: string }
  | { kind: 'archive' | 'quarantine'; target: RemoteTarget }
  /** The folder is `target.destination`. */
  | { kind: 'move'; target: RemoteTarget }
  | { kind: 'delete'; target: RemoteTarget; permanent: boolean }
  | { kind: 'kenotex_todo' | 'kenotex_event'; content: KenotexContent };

export function requestedWork(request: RequestContent): Work {
  switch (request.action) {
    case 'send': case 'forward': return { kind: request.action, content: request.content, recipients: request.recipients, subject: request.subject ?? '', folder: request.content.sent_copy === 'append' ? request.content.sent_folder : null };
    case 'label': return { kind: 'label', target: request.content.target, label: request.content.label };
    case 'delete': return { kind: 'delete', target: request.content.target, permanent: request.content.permanent };
    case 'archive': case 'quarantine': case 'move': return { kind: request.action, target: request.content.target };
    case 'kenotex_todo': case 'kenotex_event': return { kind: request.action, content: request.content };
  }
}

/** `params_json` of an operation without an approval. */
export const moveParams = z.strictObject({ target: remoteTargetSchema });
export const labelParams = z.strictObject({ target: remoteTargetSchema, label: z.string() });
export const saveParams = z.strictObject({ content: messageContentSchema.omit({ warnings: true }), recipients: z.array(recipientSchema), subject: z.string(), folder: z.string().nullable() });

/** Null if the stored parameters are missing or not what this version writes. A send, forward or deletion never comes from here. */
export function queuedWork({ kind, params }: Pick<Operation, 'kind' | 'params'>): Work | null {
  const read = <T, R>(schema: z.ZodType<T>, make: (value: T) => R): R | null => { const parsed = schema.safeParse(params); return parsed.success ? make(parsed.data) : null; };
  switch (kind) {
    case 'label': return read(labelParams, (p) => ({ kind, ...p }));
    case 'archive': case 'quarantine': case 'move': return read(moveParams, (p) => ({ kind, ...p }));
    case 'save_draft': return read(saveParams, (p) => (isCleanMessage({ ...p.content, warnings: [] }, p.subject, p.recipients) ? { kind, ...p } : null));
    case 'kenotex_todo': case 'kenotex_event': return read(kenotexContentSchema, (content) => ({ kind, content }));
    default: return null;
  }
}
