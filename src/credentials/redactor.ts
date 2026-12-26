import type { Secret } from '../domain/secret.ts';

/**
 * Registers live secrets; `redact` removes them and their base64, base64url, hex and URL encodings. A `slot` names a
 * value that is replaced over time, for example the access token of one account: only its current and previous value are kept.
 */
export interface Redactor { register(secret: Secret, slot?: string): void; redact(text: string): string }

const REDACTED = '[REDACTED]';
const MIN_FRAGMENT = 6;

export function createRedactor(): Redactor {
  const known = new Set<string>();
  /** The forms of the current and the previous value of each slot. */
  const slots = new Map<string, { value: string; forms: string[] }[]>();
  let ordered: string[] = [];
  return {
    register(secret, slot) {
      const value = secret.reveal();
      if (value === '') return;
      // HTTP drops spaces around a header value, so an endpoint knows the key without them.
      const forms = () => [...new Set([value, value.trim()].flatMap(encodings))].filter((form) => form !== '');
      if (slot === undefined) for (const form of forms()) known.add(form);
      else {
        const values = slots.get(slot) ?? [];
        if (values[0]?.value === value) return;
        slots.set(slot, [{ value, forms: forms() }, ...values.filter((entry) => entry.value !== value)].slice(0, 2));
      }
      // Longest first, so a short form never leaves the rest of a longer one behind.
      ordered = [...new Set([...known, ...[...slots.values()].flat().flatMap((entry) => entry.forms)])].sort((x, y) => y.length - x.length);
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
