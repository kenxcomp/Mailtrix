import { EXIT_CODES } from '../domain/contracts/enums.ts';
import { MailtrixError } from '../domain/errors.ts';

/** Accounts were reached but did not work. The original code stays visible in the message. */
export class AccountFailure extends MailtrixError {}

export function exitCodeOf(error: unknown): number {
  if (error instanceof AccountFailure) return EXIT_CODES.account_failed;
  if (!(error instanceof MailtrixError)) return EXIT_CODES.unexpected;
  if (error.code === 'invalid_input') return EXIT_CODES.usage;
  if (error.code === 'not_found') return EXIT_CODES.not_found;
  if (error.code === 'daemon_running') return EXIT_CODES.daemon_running;
  return EXIT_CODES.unexpected;
}
