import { untrustedText } from '../domain/text.ts';
import type { ParsedMessage } from '../domain/types.ts';

/** `ParsedMessage` plus what only the thread lookup needs. */
export interface ParsedMail extends ParsedMessage {
  /** Null when `References` names it too, because its place there counts. Otherwise it is looked up last. */
  inReplyTo: string | null;
}

/** A message about which nothing is known yet: the start of every parse, and the stored form of a placeholder. */
export function unreadableMessage(): ParsedMail {
  const empty = untrustedText('');
  return {
    status: 'failed', messageIdHeader: null, references: [], inReplyTo: null, subject: empty, fromName: null, fromAddress: null,
    replyToAddress: null, to: [], cc: [], sentAt: null, bodyText: empty, bodyMain: empty, hiddenTextRemoved: false, unchecked: 'content',
    links: [], attachments: [], authenticationResults: [], list: null, isBulk: false, priority: null,
  };
}
