import { notImplemented } from '../../domain/errors.ts';
import type { MailProviderAdapter } from '../../domain/ports.ts';
import type { EngineTimings } from '../../domain/types.ts';

/** The only module that imports `imapflow`. */
export function createImapProvider(_timings: EngineTimings = {}): MailProviderAdapter { return notImplemented('createImapProvider'); }
