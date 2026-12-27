import { X509Certificate } from 'node:crypto';
import { namedRecipients } from '../compose/recipients.ts';
import { cleanLine } from '../compose/text.ts';
import { CHANNEL_CONTENTS, CHANNEL_SEVERITIES, EGRESS_POLICIES, LLM_PROVIDERS, TLS_MODES, type OutboundChannelKind } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MODEL_DEPENDENT_CONDITIONS, ruleActionSchema, ruleMatchSchema, sectionIdSchema, type RuleAction, type RuleMatch } from '../domain/contracts/schemas.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import { DEFAULT_SMTP_PORTS, SENT_COPY_MODES, SPECIAL_FOLDERS, WRITE_POLICIES, type SpecialFolder, type WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { AccountConfig, ChannelConfig, SmtpConfig } from '../domain/types.ts';
import { validTenant } from '../oauth/tenant.ts';
import { isActing } from '../triage/rule-engine.ts';
import { parseEndpoint } from '../triage/llm/endpoint.ts';
import { notes } from './drafts.ts';
import { validFolder, validLabel } from './requests.ts';
import type { ChannelChange, NewAccount, NewChannel, NewLlmProfile, NewOAuthAccount } from './services.ts';
import type { SmtpSettings } from './write-services.ts';

export const ID = /^[a-z0-9-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Messages never repeat the value: a user may have typed a secret in the wrong place. */
export function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new MailtrixError('invalid_input', message);
}

export function text(value: string, what: string, maxChars: number): string {
  const trimmed = value.trim();
  check(trimmed !== '' && trimmed.length <= maxChars && !CONTROL.test(trimmed), `${what} must have 1 to ${maxChars} characters and no control characters`);
  return trimmed;
}

export const wholeNumber = (value: number, min: number, max: number, what: string): number => {
  check(Number.isInteger(value) && value >= min && value <= max, `${what} must be a whole number from ${min} to ${max}`);
  return value;
};

export function oneOf<T extends string>(values: readonly T[], value: T, what: string): T {
  check(values.includes(value), `${what} must be one of: ${values.join(', ')}`);
  return value;
}

export const validPolicy = (value: NewAccount['egressPolicy'] & string) => oneOf(EGRESS_POLICIES, value, 'the egress policy');

export const validWritePolicy = (value: WritePolicy) => oneOf(WRITE_POLICIES, value, 'the write policy');
export const validSpecialFolder = (value: SpecialFolder) => oneOf(SPECIAL_FOLDERS, value, 'the folder');

/** Gmail leaves them out of every listing, so they could only look empty. */
const NOT_A_GMAIL_MAILBOX = new Set(['TRASH', 'SPAM', 'DRAFT']);

/** `INBOX` is case-insensitive for every provider. Every other name is used exactly as given. */
export function validMailbox(path: string, provider: AccountConfig['provider']): string {
  check(path !== '' && path.length <= 500 && !CONTROL.test(path), 'the mailbox name must have 1 to 500 characters and no control characters');
  check(provider !== 'gmail' || !NOT_A_GMAIL_MAILBOX.has(path.toUpperCase()), 'TRASH, SPAM and DRAFT cannot be synced from Gmail');
  return path.toUpperCase() === 'INBOX' ? 'INBOX' : path;
}

/** The options that all kinds of account share. */
function validCommon(input: NewAccount | NewOAuthAccount, provider: AccountConfig['provider']) {
  check(ID.test(input.id), 'the account id must have 1 to 64 characters from a-z, 0-9 and -');
  const address = text(input.address, 'the address', 320);
  check(/^[^\s@]+@[^\s@]+$/.test(address), 'the address must look like name@domain');
  return {
    id: input.id, address, label: text(input.label ?? input.id, 'the label', 100),
    mailboxes: [...new Set((input.mailboxes?.length ? input.mailboxes : ['INBOX']).map((path) => validMailbox(path, provider)))],
    trustedAuthservIds: [...new Set((input.trustedAuthservIds ?? []).map((id) => text(id, 'the authserv-id', 255).toLowerCase()))],
    pollSeconds: wholeNumber(input.pollSeconds ?? LIMITS.pollSecondsDefault, LIMITS.pollSecondsMin, LIMITS.pollSecondsMax, 'the poll interval in seconds'),
    egressPolicy: validPolicy(input.egressPolicy ?? 'local_only'), llmProfileId: input.llmProfileId ?? null,
  };
}

export interface ValidAccount extends Omit<Required<NewAccount>, 'trustedCertPem' | 'llmProfileId'> { trustedCertPem: string | null; llmProfileId: string | null }

export function validAccount(input: NewAccount): ValidAccount {
  return { ...validCommon(input, 'imap'), ...validServer(input) };
}

/** Where and how an account logs in, for IMAP and SMTP alike. */
function validServer(input: Pick<NewAccount, 'host' | 'port' | 'tlsMode' | 'username' | 'trustedCertPem'>) {
  const host = text(input.host, 'the host', 255);
  check(/^[A-Za-z0-9._:-]+$/.test(host), 'the host must be a host name or an IP address');
  return {
    host, port: wholeNumber(input.port, 1, 65535, 'the port'), tlsMode: oneOf(TLS_MODES, input.tlsMode, 'the TLS mode'),
    username: text(input.username, 'the user name', 320), trustedCertPem: input.trustedCertPem === undefined ? null : validCertificates(input.trustedCertPem),
  };
}

/** The defaults are those of `SmtpSettings`; the user name was filled in before. */
export function validSmtp({ host, username, tlsMode = 'tls', port = DEFAULT_SMTP_PORTS[tlsMode], trustedCertPem, sentCopy = 'append' }: SmtpSettings & { username: string }): SmtpConfig {
  check(host !== undefined, 'the host of the mail server is missing');
  oneOf(TLS_MODES, tlsMode, 'the TLS mode');
  return { ...validServer({ host, port, tlsMode, username, ...(trustedCertPem === undefined ? {} : { trustedCertPem }) }), sentCopy: oneOf(SENT_COPY_MODES, sentCopy, 'the copy in Sent') };
}

export function validOAuthAccount(input: NewOAuthAccount) {
  const provider = oneOf(['gmail', 'outlook'], input.provider, 'the provider');
  check(/^[\x21-\x7e]{1,255}$/.test(input.clientId), 'the client id must have 1 to 255 characters without spaces');
  check(provider === 'outlook' || input.tenant === undefined, 'a tenant is only possible for outlook');
  return { ...validCommon(input, provider), provider, clientId: input.clientId, tenant: provider === 'outlook' ? validTenant(input.tenant) : null };
}

/** Keeps the certificate blocks only, so a private key in the same file is never stored. */
function validCertificates(pem: string): string {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  check(blocks.length > 0 && blocks.length <= 20, 'the certificate file must contain PEM certificates');
  for (const block of blocks) {
    try { new X509Certificate(block); } catch { check(false, 'the certificate file contains an unreadable certificate'); }
  }
  return `${blocks.join('\n')}\n`;
}

export function validProfile(input: NewLlmProfile): Required<NewLlmProfile> {
  check(ID.test(input.id), 'the profile id must have 1 to 64 characters from a-z, 0-9 and -');
  check(input.id !== 'none', 'the profile id "none" is reserved');
  const provider = oneOf(LLM_PROVIDERS, input.provider, 'the provider');
  const { url } = parseEndpoint(input.baseUrl);
  return {
    id: input.id, provider, baseUrl: url.href.replace(/\/+$/, ''), model: text(input.model, 'the model name', 200),
    // A declaration for a remote endpoint has no effect: the egress gate checks the destination itself.
    runsLocally: input.runsLocally ?? false,
    dailyLimit: wholeNumber(input.dailyLimit ?? LIMITS.llmDailyLimitDefault, 1, 1_000_000, 'the daily limit'),
  };
}

export interface ValidRule { name: string; match: RuleMatch; action: RuleAction; position?: number }

/** `providerOf` knows the accounts: null for an id that does not exist (yet). */
export function validRule(input: ValidRule, providerOf: (accountId: string) => AccountConfig['provider'] | null): ValidRule {
  const match = ruleMatchSchema.safeParse(input.match);
  if (!match.success) throw invalid('the rule match', match.error.issues);
  const action = ruleActionSchema.safeParse(input.action);
  if (!action.success) throw invalid('the rule action', action.error.issues);
  // Its own result would decide whether it matches.
  check(match.data.category === undefined || action.data.category === undefined, 'a rule with a category condition cannot set the category');
  check(!isActing(action.data) || MODEL_DEPENDENT_CONDITIONS.every((name) => match.data[name] === undefined),
    `a rule that acts on mail cannot use the conditions ${MODEL_DEPENDENT_CONDITIONS.join(' and ')}, because the answer of a model can decide them`);
  return {
    name: text(input.name, 'the rule name', 100), match: match.data, action: validActing(action.data, match.data.account_id === undefined ? null : providerOf(match.data.account_id)),
    ...(input.position === undefined ? {} : { position: wholeNumber(input.position, 1, 1_000_000, 'the position') }),
  };
}

/** Nobody is there to correct a text when the rule acts, so it is checked here as for a request, and stored as it will be used. */
function validActing(action: RuleAction, provider: AccountConfig['provider'] | null): RuleAction {
  const { apply_label: label, draft, move_to: folder } = action;
  check(folder === undefined || provider === 'imap', 'moving to a folder needs the condition account_id with an IMAP account');
  check(label === undefined || cleanLine(label) !== '', 'the label is empty');
  return {
    ...action,
    ...(label === undefined ? {} : { apply_label: provider === null ? cleanLine(label) : validLabel(label, provider) }),
    ...(folder === undefined ? {} : { move_to: validFolder(folder, null) }),
    ...(draft === undefined ? {} : { draft: validDraft(draft) }),
  };
}

function validDraft(draft: NonNullable<RuleAction['draft']>): NonNullable<RuleAction['draft']> {
  const intent = notes(draft.intent);
  return draft.kind === 'forward' ? { ...draft, intent, to: namedRecipients(draft.to, []).to } : { ...draft, intent };
}

function invalid(what: string, issues: readonly { path: PropertyKey[]; code?: string | undefined }[]): MailtrixError {
  const details = issues.slice(0, 5).map((i) => (i.path.length ? `${i.path.join('.')} is not valid` : i.code === 'unrecognized_keys' ? 'unknown field' : 'at least one known field is required'));
  return new MailtrixError('invalid_input', `${what} is not valid: ${[...new Set(details)].join('; ')}`);
}

export const validSectionTitle = (title: string): string => text(title, 'the title', 100);

export function validSection(input: { id: string; title: string; position?: number }): { id: string; title: string; position?: number } {
  check(sectionIdSchema.safeParse(input.id).success, 'the section id must have 1 to 64 characters from a-z, 0-9 and -, and "none" is reserved');
  return { id: input.id, title: validSectionTitle(input.title), ...(input.position === undefined ? {} : { position: wholeNumber(input.position, 1, 1_000_000, 'the position') }) };
}

export function validPreference(value: string): string {
  const trimmed = value.trim();
  check(trimmed !== '' && [...trimmed].length <= LIMITS.preferenceMaxChars, `a preference must have 1 to ${LIMITS.preferenceMaxChars} characters`);
  check(trimmed.isWellFormed() && !trimmed.includes('\0'), 'a preference must be plain text');
  return trimmed;
}

const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$/;

/** More than the minimal text needs an explicit choice of accounts in the same call, so a channel for all accounts is never widened by accident. */
function validRouting({ minSeverity, content, accountIds }: ChannelChange) {
  check(content === undefined || content === 'minimal' || accountIds !== undefined, `the content "metadata" or "full" needs the accounts it applies to, or all accounts explicitly`);
  return {
    ...(minSeverity === undefined ? {} : { minSeverity: oneOf(CHANNEL_SEVERITIES, minSeverity, 'the minimum severity') }),
    ...(content === undefined ? {} : { content: oneOf(CHANNEL_CONTENTS, content, 'the content') }),
    ...(accountIds === undefined ? {} : { accountIds: accountIds === null ? null : [...new Set(accountIds)] }),
  };
}

export function validChannelChange(change: ChannelChange): ReturnType<typeof validRouting> {
  const valid = validRouting(change);
  check(Object.keys(valid).length > 0, 'nothing to change was given');
  return valid;
}

/** Everything but the secret. */
export function validChannel(input: NewChannel): Omit<ChannelConfig, 'credentialRef' | 'kind'> & { kind: OutboundChannelKind } {
  const { id, chatId, topicId, allowLocalNetwork } = input;
  const kind = oneOf(['webhook', 'telegram', 'feishu'], input.kind, 'the kind of channel');
  check(ID.test(id), 'the channel id must have 1 to 64 characters from a-z, 0-9 and -');
  check(id !== NATIVE_CHANNEL_ID, `the channel id "${NATIVE_CHANNEL_ID}" is reserved`);
  check(kind === 'telegram' ? chatId !== undefined : chatId === undefined && topicId === undefined, 'a chat id is required for telegram, and only telegram has a chat and a topic id');
  check(chatId === undefined || CHAT_ID.test(chatId), 'the chat id must be a number or an @name');
  check(kind === 'webhook' || !allowLocalNetwork, 'only a webhook can be allowed to reach the local network');
  return {
    id, kind, enabled: true, minSeverity: 'important', content: 'minimal', accountIds: null, ...validRouting(input),
    settings: {
      ...(chatId === undefined ? {} : { chatId }), ...(topicId === undefined ? {} : { topicId: wholeNumber(topicId, 1, Number.MAX_SAFE_INTEGER, 'the topic id') }),
      ...(allowLocalNetwork ? { allowLocalNetwork } : {}),
    },
  };
}
