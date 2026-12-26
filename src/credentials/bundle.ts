import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import { unavailable } from './probe.ts';

const VERSION = 'v1';

/** One part of a bundle as it is stored. */
export interface BundlePart { ref: string; secret: Secret }

export function partRefs(ref: string, parts: number): string[] { return Array.from({ length: parts }, (_, index) => `${ref}-${index}`); }

/** Binding the hash to the ref detects a part, or a whole bundle, that was copied from another one. */
function digest(ref: string, json: string): string { return createHash('sha256').update(`${ref}\0${json}`).digest('hex'); }

/** Cuts the JSON of a bundle into parts (plan 2, section 6.2). `security -i` limits a line, so one item cannot hold it. */
export function encodeBundle(ref: string, value: object): BundlePart[] {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > LIMITS.bundleMaxBytes) throw new MailtrixError('credential_too_large', `the secrets are longer than ${LIMITS.bundleMaxBytes} bytes`);
  const bytes = Buffer.from(`${VERSION}\n${digest(ref, json)}\n${json}`);
  const parts: BundlePart[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + LIMITS.bundlePartBytes, bytes.length);
    // Every part is text of its own, so a character stays whole.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    parts.push({ ref: `${ref}-${parts.length}`, secret: new Secret(bytes.toString('utf8', start, end)) });
    start = end;
  }
  return parts;
}

/** Writes all parts and reads them back: only that proves the write. */
export async function writeBundle(store: CredentialStore, ref: string, parts: readonly BundlePart[]): Promise<void> {
  await store.setParts(parts);
  const stored = await readText(store, ref, parts.length).catch((error: unknown) => {
    if (error instanceof MailtrixError && error.code === 'credential_missing') throw unavailable('the keychain did not store every part');
    throw error;
  });
  if (stored !== parts.map(({ secret }) => secret.reveal()).join('')) throw unavailable('the keychain returned a different value than was stored');
}

/** The checked content. A missing, damaged or foreign part is `credential_missing`, never a partial secret. */
export async function readBundle<T>(store: CredentialStore, ref: string, parts: number, schema: z.ZodType<T>): Promise<T> {
  const text = await readText(store, ref, parts);
  const [version, hash, ...rest] = text.split('\n');
  const json = rest.join('\n');
  if (version !== VERSION || hash !== digest(ref, json)) throw damaged();
  try {
    return schema.parse(JSON.parse(json));
  } catch {
    throw damaged();
  }
}

async function readText(store: CredentialStore, ref: string, parts: number): Promise<string> {
  if (parts < 1) throw damaged();
  let text = '';
  for (const part of partRefs(ref, parts)) text += (await store.get(part)).reveal();
  return text;
}

function damaged(): MailtrixError { return new MailtrixError('credential_missing', 'the stored login is missing or damaged'); }
