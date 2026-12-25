import { notImplemented } from '../domain/errors.ts';
import type { Logger } from '../domain/ports.ts';
import type { Secret } from '../domain/secret.ts';

/** Registers live secrets; `redact` removes them and their base64, base64url, hex and URL encodings. */
export interface Redactor { register(secret: Secret): void; redact(text: string): string }
export function createRedactor(): Redactor { return notImplemented('createRedactor'); }
/** One JSON object per line. Unknown fields are dropped. */
export function createLogger(_write: (line: string) => void, _redactor: Redactor): Logger { return notImplemented('createLogger'); }
