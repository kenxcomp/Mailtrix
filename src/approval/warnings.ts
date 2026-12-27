import { domainOf, hostOf, sameAddress } from '../compose/address.ts';
import { attachmentWarnings } from '../compose/attachment-warnings.ts';
import { omittedNames } from '../compose/body.ts';
import { linksIn, misleadingLinks } from '../compose/links.ts';
import { answerRecipients } from '../compose/recipients.ts';
import type { SourceMessage } from '../compose/source.ts';
import type { AttachedFile, Recipient, Warning } from '../domain/contracts/write-schemas.ts';
import { SHARED_MAIL_DOMAINS, WARNING_CODES, type ApprovalAction, type DraftEngine, type DraftKind, type DraftOrigin, type WarningCode } from '../domain/contracts/writes.ts';
import { isHomograph } from '../security/links.ts';

/** More than these would push everything else off the screen. The text itself is shown in full. */
const SHOWN = 20;
const shortList = (values: string[]): string[] => (values.length > SHOWN ? [...values.slice(0, SHOWN), `and ${values.length - SHOWN} more`] : values);

export interface MessageFacts {
  kind: DraftKind;
  /** The account's own address. */
  from: string;
  recipients: readonly Recipient[];
  /** The finished text, which for Markdown is the plain part of `html`. */
  text: string; html: string | null;
  attachments: readonly AttachedFile[];
  engine: DraftEngine | null; author: DraftOrigin; source: SourceMessage | null;
  /** The notes behind the text, if any are known. */
  intent: string | null;
}

/** Plan 3, section 6.4, and plan 4A, sections 6.7 and 6.8. The same function at the request and at the approval, from what is stored. */
export function messageWarnings(facts: MessageFacts): Warning[] {
  const { kind, from, recipients, source, engine, author } = facts;
  const answers = kind === 'reply' || kind === 'reply_all';
  const found = new Map<WarningCode, string[]>();
  const add = (code: WarningCode, applies: boolean, values: string[] = []) => { if (applies) found.set(code, values); };
  const addresses = (code: WarningCode, applies: (recipient: Recipient) => boolean) => {
    const values = recipients.filter(applies).map(({ address }) => address);
    add(code, values.length > 0, values);
  };

  const isSender = (address: string) => source !== null && source.fromAddress !== null && sameAddress(source.fromAddress, address);
  if (source) {
    // Mail from before this version has only the signal, not the address.
    const signal = source.references === null && source.security.codes.includes('reply_to_mismatch');
    const differs = source.replyTo !== null && !isSender(source.replyTo);
    add('reply_to_mismatch', differs || signal, differs ? [source.fromAddress ?? '', source.replyTo!] : []);
    add('reply_to_unknown', answers && source.references === null && !signal);
    const skipped = answers ? skippedOf(kind, source, from, recipients) : 0;
    add('address_skipped', skipped > 0, [String(skipped)]);
    add('risky_source', source.security.level !== 'none');
    const omitted = kind === 'forward' ? omittedNames(source, facts.attachments) : [];
    // Names tell something only if others of the original are included.
    add('attachments_omitted', omitted.length > 0, omitted.length < source.attachments.length ? shortList(omitted) : []);
  }
  addresses('new_recipient', ({ origin }) => origin === 'agent' || origin === 'rule' || (origin === 'user' && (answers || author === 'chat')));
  addresses('external_domain', ({ address }) => !isSender(address) && !sameAddress(address, from)
    && (SHARED_MAIL_DOMAINS.has(domainOf(from)) || domainOf(address) !== domainOf(from)));
  addresses('lookalike_address', ({ address }) => isHomograph(hostOf(address)) || looksLike(address, from) || (source?.fromAddress != null && looksLike(address, source.fromAddress)));
  add('agent_text', author === 'mcp');
  add('model_text', engine === 'llm');
  add('raw_notes', engine === 'template');
  const links = author === 'mcp' || engine === 'llm' ? newLinks(facts) : [];
  add('new_links', links.length > 0, shortList(links));
  const misleading = facts.html === null ? [] : misleadingLinks(facts.html);
  add('misleading_link', misleading.length > 0, shortList(misleading));
  for (const { code, values } of attachmentWarnings(facts.attachments)) add(code, true, values);
  return inOrder(found);
}

/** For a request that acts on one message. Moving risky mail out of the way needs no warning about the mail. */
export function actionWarnings(action: ApprovalAction, source: SourceMessage): Warning[] {
  return source.security.level !== 'none' && action !== 'quarantine' && action !== 'delete' ? [{ code: 'risky_source', values: [] }] : [];
}

/** What was stored with the request, and what is found now. */
export function mergeWarnings(stored: readonly Warning[], current: readonly Warning[]): Warning[] {
  const merged = new Map<WarningCode, string[]>();
  for (const { code, values } of [...stored, ...current]) merged.set(code, [...new Set([...(merged.get(code) ?? []), ...values])]);
  return inOrder(merged);
}

const inOrder = (found: ReadonlyMap<WarningCode, string[]>): Warning[] => WARNING_CODES.flatMap((code) => (found.has(code) ? [{ code, values: found.get(code)! }] : []));

/** Only while the recipients are those of the original. Whoever names others has seen which ones. */
function skippedOf(kind: DraftKind, source: SourceMessage, from: string, recipients: readonly Recipient[]): number {
  const { to, cc, skipped } = answerRecipients(kind, source, from);
  const list = (field: Recipient['field']) => recipients.filter((r) => r.field === field).map(({ address }) => address).join();
  return list('to') === to.join() && list('cc') === cc.join() ? skipped : 0;
}

function newLinks({ text, source, intent, author }: MessageFacts): string[] {
  // Notes of a model can repeat a link that a mail had asked it for.
  const known = linksIn([source?.subject, source?.fromName, source?.fromAddress, source?.bodyText, source?.bodyMain, ...(source?.attachments ?? []), author === 'mcp' || author === 'chat' ? '' : intent].join('\n'));
  const exact = new Set(known);
  // A quote can end in the middle of a link.
  const cut = /(\S+)\n(?:> )?\[\d+ more characters of the original are not included\]/.exec(text)?.[1];
  return linksIn(text).filter((link) => !exact.has(link) && !(cut !== undefined && cut.endsWith(link) && known.some((other) => other.startsWith(link))));
}

const CONFUSED: readonly (readonly [string, string])[] = [['rn', 'm'], ['vv', 'w'], ['cl', 'd'], ['0', 'o'], ['1', 'l'], ['i', 'l'], ['5', 's']];
const skeleton = (text: string): string => CONFUSED.reduce((value, [from, to]) => value.replaceAll(from, to), text.toLowerCase());

/** Two addresses, or their domains, that a reader could take for the same one. */
function looksLike(a: string, b: string): boolean {
  const imitates = (x: string, y: string) => x.toLowerCase() !== y.toLowerCase() && skeleton(x) === skeleton(y);
  const local = (address: string) => address.slice(0, address.lastIndexOf('@')).replace(/[-_.]/g, '');
  const sameForm = skeleton(local(a)) === skeleton(local(b)) && skeleton(hostOf(a)) === skeleton(hostOf(b));
  return (sameForm && !sameAddress(a, b)) || imitates(hostOf(a), hostOf(b)) || imitates(domainOf(a), domainOf(b));
}
