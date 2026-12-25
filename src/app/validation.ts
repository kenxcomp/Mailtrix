import { X509Certificate } from 'node:crypto';
import { EGRESS_POLICIES, LLM_PROVIDERS, TLS_MODES } from '../domain/contracts/enums.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { ruleActionSchema, ruleMatchSchema, type RuleAction, type RuleMatch } from '../domain/contracts/schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import { parseEndpoint } from '../triage/llm/endpoint.ts';
import type { NewAccount, NewLlmProfile } from './services.ts';

const ID = /^[a-z0-9-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Messages never repeat the value: a user may have typed a secret in the wrong place. */
function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new MailtrixError('invalid_input', message);
}

function text(value: string, what: string, maxChars: number): string {
  const trimmed = value.trim();
  check(trimmed !== '' && trimmed.length <= maxChars && !CONTROL.test(trimmed), `${what} must have 1 to ${maxChars} characters and no control characters`);
  return trimmed;
}

const wholeNumber = (value: number, min: number, max: number, what: string): number => {
  check(Number.isInteger(value) && value >= min && value <= max, `${what} must be a whole number from ${min} to ${max}`);
  return value;
};

function oneOf<T extends string>(values: readonly T[], value: T, what: string): T {
  check(values.includes(value), `${what} must be one of: ${values.join(', ')}`);
  return value;
}

export const validPolicy = (value: NewAccount['egressPolicy'] & string) => oneOf(EGRESS_POLICIES, value, 'the egress policy');

/** `INBOX` is case-insensitive in IMAP. Every other name is used exactly as given. */
export function validMailbox(path: string): string {
  check(path !== '' && path.length <= 500 && !CONTROL.test(path), 'the mailbox name must have 1 to 500 characters and no control characters');
  return path.toUpperCase() === 'INBOX' ? 'INBOX' : path;
}

export interface ValidAccount extends Omit<Required<NewAccount>, 'trustedCertPem' | 'llmProfileId'> { trustedCertPem: string | null; llmProfileId: string | null }

export function validAccount(input: NewAccount): ValidAccount {
  check(ID.test(input.id), 'the account id must have 1 to 64 characters from a-z, 0-9 and -');
  const address = text(input.address, 'the address', 320);
  check(/^[^\s@]+@[^\s@]+$/.test(address), 'the address must look like name@domain');
  const host = text(input.host, 'the host', 255);
  check(/^[A-Za-z0-9._:-]+$/.test(host), 'the host must be a host name or an IP address');
  return {
    id: input.id, address, host, port: wholeNumber(input.port, 1, 65535, 'the port'), tlsMode: oneOf(TLS_MODES, input.tlsMode, 'the TLS mode'),
    username: text(input.username, 'the user name', 320), label: text(input.label ?? input.id, 'the label', 100),
    mailboxes: [...new Set((input.mailboxes?.length ? input.mailboxes : ['INBOX']).map(validMailbox))],
    trustedCertPem: input.trustedCertPem === undefined ? null : validCertificates(input.trustedCertPem),
    trustedAuthservIds: [...new Set((input.trustedAuthservIds ?? []).map((id) => text(id, 'the authserv-id', 255).toLowerCase()))],
    pollSeconds: wholeNumber(input.pollSeconds ?? LIMITS.pollSecondsDefault, LIMITS.pollSecondsMin, LIMITS.pollSecondsMax, 'the poll interval in seconds'),
    egressPolicy: validPolicy(input.egressPolicy ?? 'local_only'), llmProfileId: input.llmProfileId ?? null,
  };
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

export function validRule(input: ValidRule): ValidRule {
  const match = ruleMatchSchema.safeParse(input.match);
  if (!match.success) throw invalid('the rule match', match.error.issues);
  const action = ruleActionSchema.safeParse(input.action);
  if (!action.success) throw invalid('the rule action', action.error.issues);
  return {
    name: text(input.name, 'the rule name', 100), match: match.data, action: action.data,
    ...(input.position === undefined ? {} : { position: wholeNumber(input.position, 1, 1_000_000, 'the position') }),
  };
}

function invalid(what: string, issues: readonly { path: PropertyKey[]; code?: string | undefined }[]): MailtrixError {
  const details = issues.slice(0, 5).map((i) => (i.path.length ? `${i.path.join('.')} is not valid` : i.code === 'unrecognized_keys' ? 'unknown field' : 'at least one known field is required'));
  return new MailtrixError('invalid_input', `${what} is not valid: ${[...new Set(details)].join('; ')}`);
}

export function validPreference(value: string): string {
  const trimmed = value.trim();
  check(trimmed !== '' && [...trimmed].length <= LIMITS.preferenceMaxChars, `a preference must have 1 to ${LIMITS.preferenceMaxChars} characters`);
  check(trimmed.isWellFormed() && !trimmed.includes('\0'), 'a preference must be plain text');
  return trimmed;
}
