import { LIMITS } from '../domain/contracts/limits.ts';
import type { Recipient } from '../domain/contracts/write-schemas.ts';
import { SHARED_MAIL_DOMAINS, type DraftKind, type DraftOrigin, type RecipientOrigin } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { domainOf, parseAddress, sameAddress } from './address.ts';
import type { SourceMessage } from './source.ts';

export interface Recipients { to: string[]; cc: string[] }

/** The addresses that the user or an agent has named. */
export function namedRecipients(to: readonly string[], cc: readonly string[]): Recipients {
  const read = (values: readonly string[]) => values.map((value) => {
    const address = parseAddress(value);
    if (address === null) throw new MailtrixError('invalid_input', 'an address is not valid; give it as name@domain, without a display name');
    return address;
  });
  return checked({ to: read(to), cc: read(cc) });
}

/** Whom an answer goes to if nobody names a recipient, and how many addresses of the original cannot be used. */
export function answerRecipients(kind: DraftKind, source: SourceMessage, own: string): Recipients & { skipped: number } {
  const sender = answerAddress(source);
  let skipped = 0;
  const usable = (values: readonly (string | null)[]) => values.flatMap((value) => {
    const address = value === null ? null : parseAddress(value);
    if (address === null) skipped += 1;
    return address === null ? [] : [address];
  });
  const others = (values: readonly string[]) => (kind === 'reply_all' ? usable(values).filter((address) => !sameAddress(address, own)) : []);
  const found = distinct({ to: [...usable([sender]), ...others(source.to)], cc: others(source.cc) });
  return { ...found, skipped };
}

/** Another `Reply-To` counts only within the sender's own domain: at a shared one, or elsewhere, it can be a stranger. */
function answerAddress({ fromAddress, replyTo }: SourceMessage): string | null {
  if (fromAddress === null || replyTo === null) return fromAddress;
  const domain = domainOf(fromAddress);
  return domainOf(replyTo) === domain && !SHARED_MAIL_DOMAINS.has(domain) && parseAddress(replyTo) !== null ? replyTo : fromAddress;
}

/** In a chat a model can name one. The addresses that the user typed there are told apart by `drafts.typed_json`. */
const NAMED_BY = { cli: 'user', mcp: 'agent', rule: 'rule', chat: 'agent' } as const satisfies Record<DraftOrigin, RecipientOrigin>;

/** Who chose each address. One that the original already holds counts as the original's, whoever repeated it. `typed`: by the user, in a chat. */
export function withOrigins(kind: DraftKind, { to, cc }: Recipients, source: SourceMessage | null, author: DraftOrigin, typed: readonly string[] = []): Recipient[] {
  const senders = source ? [source.fromAddress, ...(kind === 'reply' || kind === 'reply_all' ? [answerAddress(source)] : [])] : [];
  const holds = (values: readonly (string | null)[], address: string) => values.some((value) => value !== null && sameAddress(value, address));
  const originOf = (address: string): RecipientOrigin => {
    if (holds(senders, address)) return 'sender';
    if (source && holds([...source.to, ...source.cc], address)) return 'original';
    return author === 'chat' && holds(typed, address) ? 'user' : NAMED_BY[author];
  };
  const field = (name: Recipient['field'], values: readonly string[]) => values.map((address) => ({ address, field: name, origin: originOf(address) }));
  return [...field('to', to), ...field('cc', cc)];
}

/** At least one and not too many, each address once. */
export function checked(recipients: Recipients): Recipients {
  const { to, cc } = distinct(recipients);
  if (to.length === 0) throw new MailtrixError('invalid_input', 'the message needs a recipient; name one');
  if (to.length + cc.length > LIMITS.recipientsMax) throw new MailtrixError('invalid_input', `a message can have at most ${LIMITS.recipientsMax} recipients; name them`);
  return { to, cc };
}

function distinct({ to, cc }: Recipients): Recipients {
  const seen = new Set<string>();
  const once = (values: string[]) => values.filter((address) => !seen.has(address.toLowerCase()) && seen.add(address.toLowerCase()));
  return { to: once(to), cc: once(cc) };
}
