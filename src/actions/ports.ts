import type { KenotexContent } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { Dispatch } from '../domain/ports.ts';

/** Creates one item in Kenotex. The errors mean what they mean for a `MailWriter`. */
export interface KenotexItems {
  create(kind: 'kenotex_todo' | 'kenotex_event', content: KenotexContent, dispatch: Dispatch, signal: AbortSignal): Promise<void>;
}

/** Some places of a message were changed and others were not, for whatever reason. Goes before every other result. */
export class PartialChange extends MailtrixError {
  constructor() { super('outcome_unknown', 'only some copies of the message could be changed'); this.name = 'PartialChange'; }
}
