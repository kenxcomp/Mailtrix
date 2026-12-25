import { MailtrixError } from '../../domain/errors.ts';
import type { ImapFlowError } from './provider.ts';

/** The server refused the login without saying why. One is retried, several in a row count as a wrong password. */
export class UncodedLoginRefusal extends MailtrixError {
  constructor() { super('auth_failed', 'the server refused the login without giving a reason'); }
}

const TEMPORARY_REFUSALS = new Set(['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG']);
/** `ETHROTTLE` is "try again later". As a refusal it would count against the message that was asked for. */
const TIMEOUTS = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'ETIMEDOUT', 'ETHROTTLE']);
/** Say only that the connection is gone. An earlier `error` event knows why. */
const CONNECTION_GONE = /^(NoConnection|EConnectionClosed|StateLogout|ClosedAfterConnect\w*)$/;
const NETWORK = /^(E(CONN|HOST|NET|PIPE|AI_|NOTFOUND|ADDR|ACCES|PERM)\w*|UND_ERR\w*)$/;
const UNTRUSTED = /CERT|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH/;

/**
 * Turns any error of the IMAP library into a safe one. The original is dropped: it can carry server
 * text and the command that failed. `connectionError` is the last `error` event of the client.
 */
export function toSafeError(caught: unknown, connectionError: unknown = null): MailtrixError {
  if (caught instanceof MailtrixError) return caught;
  const error = (caught ?? {}) as Partial<ImapFlowError>;
  if (error.authenticationFailed && (error.responseStatus === 'NO' || error.responseStatus === 'BAD')) return loginRefused(error.serverResponseCode);
  if (error.mailboxMissing || error.serverResponseCode === 'NONEXISTENT') return new MailtrixError('mailbox_missing', 'the server does not have this mailbox');
  const code = String(error.code ?? '');
  if (CONNECTION_GONE.test(code) || (code === '' && !error.tlsFailed && !error.responseStatus)) {
    return connectionError ? toSafeError(connectionError) : new MailtrixError('network_error', 'the connection was lost');
  }
  if (TIMEOUTS.has(code)) return new MailtrixError('timeout', 'the server did not answer in time');
  if (UNTRUSTED.test(code)) return new MailtrixError('tls_untrusted_certificate', 'the server certificate is not trusted');
  if (error.tlsFailed && code === '') return new MailtrixError('starttls_unavailable', 'the server does not offer STARTTLS');
  if (error.tlsFailed || /^(ERR_SSL|ERR_TLS|EPROTO)/.test(code)) return new MailtrixError('tls_error', 'the secure connection could not be set up');
  if (NETWORK.test(code)) return new MailtrixError('network_error', 'the connection failed');
  return new MailtrixError('protocol_error', 'the server gave an unexpected answer');
}

function loginRefused(code: string | undefined): MailtrixError {
  if (code === 'AUTHENTICATIONFAILED') return new MailtrixError('auth_failed', 'the server rejected the user name or password');
  if (code !== undefined && TEMPORARY_REFUSALS.has(code)) return new MailtrixError('auth_temporarily_refused', 'the server refuses logins at the moment');
  return new UncodedLoginRefusal();
}
