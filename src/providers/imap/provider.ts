import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { MailtrixError } from '../../domain/errors.ts';
import type { MailProviderAdapter } from '../../domain/ports.ts';
import type { EngineTimings } from '../../domain/types.ts';
import { toSafeError } from './errors.ts';
import { ImapSession } from './session.ts';
import { tlsOptions } from './tls-policy.ts';

/** For the types of the neighboring files, so `imapflow` is imported in one place only. */
export type { FetchMessageObject, ImapFlow, ImapFlowError } from 'imapflow';

/** The only module that imports `imapflow`. */
export function createImapProvider(timings: EngineTimings = {}): MailProviderAdapter {
  return {
    kind: 'imap',
    async connect(account, credential, signal) {
      if (signal.aborted) throw stopped();
      let connectionError: unknown = null;
      const client = new ImapFlow({
        host: account.host, port: account.port, secure: account.tlsMode === 'tls',
        // Unset, the library would continue without encryption when STARTTLS is missing.
        ...(account.tlsMode === 'starttls' ? { doSTARTTLS: true } : {}),
        auth: { user: account.username, pass: credential.reveal() },
        tls: tlsOptions(account), clientInfo: { name: 'Mailtrix' },
        logger: false, disableCompression: true, disableAutoIdle: true, disableAutoEnable: true, disableIMAP4rev2: true,
        maxLiteralSize: LIMITS.maxLiteralBytes, maxResponseSize: LIMITS.maxResponseBytes,
        connectionTimeout: timings.connectTimeoutMs ?? LIMITS.connectTimeoutMs,
        greetingTimeout: timings.greetingTimeoutMs ?? LIMITS.greetingTimeoutMs,
        socketTimeout: timings.socketIdleTimeoutMs ?? LIMITS.socketIdleTimeoutMs,
      } as ImapFlowOptions);
      // Stays attached for good: an `error` event without a listener would end the daemon.
      client.on('error', (error) => { connectionError ??= error; });
      const abort = () => client.close();
      signal.addEventListener('abort', abort, { once: true });
      client.once('close', () => signal.removeEventListener('abort', abort));
      try {
        await client.connect();
      } catch (error) {
        client.close();
        signal.removeEventListener('abort', abort);
        throw signal.aborted ? stopped() : toSafeError(error, connectionError);
      }
      // The library would otherwise add these items to every FETCH on its own.
      client.capabilities.delete('OBJECTID');
      client.capabilities.delete('X-GM-EXT-1');
      return new ImapSession(client, () => connectionError);
    },
  };
}

function stopped(): MailtrixError { return new MailtrixError('network_error', 'the connection was stopped'); }
