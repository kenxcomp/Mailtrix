import type { SecuritySignals } from '../domain/types.ts';

/** What a reply, a forward or an action needs to know about the stored message. All text is untrusted. */
export interface SourceMessage {
  id: number; accountId: string; contentKey: string;
  fromName: string | null; fromAddress: string | null;
  /** Null without one, and for mail from before Phase 3 (`references` is null then), where it is not known. */
  replyTo: string | null;
  to: string[]; cc: string[]; subject: string; sentAt: number | null; receivedAt: number;
  bodyText: string; bodyMain: string;
  /** The names, each at its `attachments.position`. */
  attachments: string[];
  /** Only the first part of the mail was read, so it can have more attachments than these. */
  attachmentsCut: boolean;
  messageIdHeader: string | null; references: string[] | null; providerThread: string | null;
  security: SecuritySignals;
}
