import { LIMITS } from '../domain/contracts/limits.ts';
import type { DraftKind } from '../domain/contracts/writes.ts';
import type { AccountConfig } from '../domain/types.ts';
import type { SourceMessage } from './source.ts';
import { cleanLine } from './text.ts';

const PREFIXES = { reply: /^re\s*:/i, reply_all: /^re\s*:/i, forward: /^fwd?\s*:/i } as const;
/** Printable ASCII in brackets. Anything else in the original's header is not repeated. */
const MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,500}>$/;

/** One line, with the prefix of its kind unless it has one. */
export function subjectFor(kind: DraftKind, given: string | undefined, source: SourceMessage | null): string {
  const subject = cleanLine(given ?? source?.subject ?? '');
  if (kind === 'new' || PREFIXES[kind].test(subject)) return subject;
  return cleanLine(`${kind === 'forward' ? 'Fwd' : 'Re'}: ${subject}`);
}

export interface Threading { inReplyTo: string | null; references: string[]; thread: string | null }

/** A forward starts a new thread. Of mail from before Phase 3 only its own id is known. */
export function threadingFor(kind: DraftKind, subject: string, source: SourceMessage | null, provider: AccountConfig['provider']): Threading {
  if (!source || kind === 'forward' || kind === 'new') return { inReplyTo: null, references: [], thread: null };
  const thread = provider === 'gmail' && bare(subject) === bare(source.subject) ? source.providerThread : null;
  const own = source.messageIdHeader;
  if (own === null || !MESSAGE_ID.test(own)) return { inReplyTo: null, references: [], thread };
  const earlier = (source.references ?? []).filter((id) => MESSAGE_ID.test(id) && id !== own);
  return { inReplyTo: own, references: [...earlier, own].slice(-LIMITS.referencesMax), thread };
}

const bare = (subject: string): string => cleanLine(subject).replace(/^(?:re\s*:\s*)+/i, '');
