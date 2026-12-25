import { unreadableMessage, type ParsedMail } from '../content/message.ts';
import type { ContentParser } from '../content/parser.ts';
import type { SecurityAnalyzer } from '../domain/ports.ts';
import type { AccountConfig } from '../domain/types.ts';
import type { SyncDeps } from '../sync/ports.ts';

/** Joins content parsing and security analysis for the sync engine. */
export function createMessageReader(parser: ContentParser, analyzer: SecurityAnalyzer): Pick<SyncDeps, 'read' | 'placeholder'> {
  const analyze = (parsed: ParsedMail, account: AccountConfig) => ({
    parsed, inReplyTo: parsed.inReplyTo, security: analyzer.analyze(parsed, { trustedAuthservIds: account.trustedAuthservIds }),
  });
  return {
    read: async (source, complete, account) => analyze(await parser.parse(source, { complete }), account),
    placeholder: (account) => analyze(unreadableMessage(), account),
  };
}
