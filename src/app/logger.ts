import type { LogFields, Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';

/** Registers live secrets; `redact` removes them and their base64, base64url, hex and URL encodings. */
export interface Redactor { register(secret: Secret): void; redact(text: string): string }

const REDACTED = '[REDACTED]';
const MIN_FRAGMENT = 6;

export function createRedactor(): Redactor {
  const known = new Set<string>();
  let ordered: string[] = [];
  return {
    register(secret) {
      const value = secret.reveal();
      if (value === '') return;
      for (const form of encodings(value)) known.add(form);
      // Longest first, so a short form never leaves the rest of a longer one behind.
      ordered = [...known].sort((a, b) => b.length - a.length);
    },
    redact(text) {
      let result = text;
      for (const form of ordered) result = result.replaceAll(form, REDACTED);
      return result;
    },
  };
}

function encodings(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const stored = Buffer.from(bytes.toString('base64url')).toString('hex');
  const hex = bytes.toString('hex');
  const forms = [
    value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value.toWellFormed()), encodeURI(value.toWellFormed()),
    new URLSearchParams([['', value]]).toString().slice(1), hex, hex.toUpperCase(), stored, stored.toUpperCase(),
    bytes.toString('base64'), bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url'),
  ];
  // Inside a longer base64 text (SASL PLAIN, Basic auth) the secret can start at any of three bit offsets.
  for (const offset of [0, 1, 2]) {
    const shifted = Buffer.concat([Buffer.alloc(offset), bytes]);
    const whole = Math.floor((shifted.length * 8) / 6);
    const start = Math.ceil((offset * 8) / 6);
    for (const encoding of ['base64', 'base64url'] as const) {
      const fragment = shifted.toString(encoding).slice(start, whole);
      if (fragment.length >= MIN_FRAGMENT) forms.push(fragment);
    }
  }
  return forms;
}

const STRING_FIELDS = ['accountId', 'profileId', 'code', 'state'] as const;
const NUMBER_FIELDS = ['mailboxId', 'messageId', 'count', 'durationMs'] as const;
const MAX_FIELD_CHARS = 100;

/** One JSON object per line. Unknown fields are dropped. */
export function createLogger(write: (line: string) => void, redactor: Redactor): Logger {
  return {
    log(level, event, fields: LogFields = {}) {
      const line: Record<string, string | number> = { at: new Date().toISOString(), level, event: String(event).slice(0, MAX_FIELD_CHARS) };
      for (const key of STRING_FIELDS) if (typeof fields[key] === 'string') line[key] = fields[key].slice(0, MAX_FIELD_CHARS);
      for (const key of NUMBER_FIELDS) if (typeof fields[key] === 'number') line[key] = fields[key];
      write(redactor.redact(JSON.stringify(line)));
    },
  };
}

export const silentLogger: Logger = { log() {} };
