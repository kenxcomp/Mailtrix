import type { DatabaseSync } from 'node:sqlite';
import type { SourceMessage } from '../compose/source.ts';
import { MailtrixError } from '../domain/errors.ts';
import { readSource } from '../storage/source-messages.ts';
import type { Turn } from './context.ts';
import { mailOf } from './handles.ts';
import { conversationOf } from './views.ts';

/** The message with this name in the conversation. An unknown name is an error and never a guess. */
export function messageOf(db: DatabaseSync, t: Turn, handle: string): number { return sourceOf(db, t, handle).id; }

export function sourceOf(db: DatabaseSync, t: Turn, handle: string): SourceMessage {
  const id = mailOf(conversationOf(db, t).handles, handle);
  const source = id === null ? null : readSource(db, id);
  if (source?.accountId !== t.accountId) throw new MailtrixError('not_found', `no mail is called ${handle} in this chat; list it first`);
  return source;
}
