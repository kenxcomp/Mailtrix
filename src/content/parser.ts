import { notImplemented } from '../domain/errors.ts';
import type { ParsedMessage } from '../domain/types.ts';

export interface ContentParser {
  /**
   * Never rejects because of the content: a timeout, crash or malformed source gives `status: 'failed'`
   * with whatever headers could be read safely. `complete` is false when the source was cut.
   */
  parse(source: Uint8Array, options: { complete: boolean }): Promise<ParsedMessage>;
  close(): Promise<void>;
}
/** One worker thread, replaced after a timeout. `timeoutMs` starts when parsing starts. */
export function createContentParser(_options: { timeoutMs?: number } = {}): ContentParser { return notImplemented('createContentParser'); }
