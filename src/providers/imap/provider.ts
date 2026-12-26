import type { MailProviderAdapter } from '../../domain/ports.ts';
import type { EngineTimings } from '../../domain/types.ts';
import { openConnection } from './client.ts';
import { ImapSession } from './session.ts';

export function createImapProvider(timings: EngineTimings = {}): MailProviderAdapter {
  return {
    kind: 'imap',
    async connect(account, credential, signal) {
      const { client, connectionError } = await openConnection(timings, account, credential, signal);
      return new ImapSession(client, connectionError);
    },
  };
}
