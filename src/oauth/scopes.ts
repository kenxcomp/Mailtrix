import type { Redactor } from '../credentials/redactor.ts';
import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { GRAPH_SCOPE_PREFIX, OAUTH_SCOPES } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';

const MAX_SHOWN = 5;
const SHOWABLE = /^[A-Za-z0-9:/._-]{1,100}$/;

const normalized = (scope: string): string => {
  const lower = scope.toLowerCase();
  const prefix = GRAPH_SCOPE_PREFIX.toLowerCase();
  return lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
};

/**
 * The needed scope and nothing outside the list. A list of allowed scopes also stops write scopes nobody thought of.
 * The names come from the server, which could repeat a secret there. `redactor` knows those of this login.
 */
export function checkScopes(provider: OAuthProviderKind, granted: readonly string[], redactor: Redactor): void {
  const { required, accepted } = OAUTH_SCOPES[provider];
  const allowed = new Set([required, ...accepted].map(normalized));
  const extra = granted.filter((scope) => !allowed.has(normalized(scope)));
  if (extra.length > 0) {
    const names = extra.filter((scope) => SHOWABLE.test(scope) && redactor.redact(scope) === scope).slice(0, MAX_SHOWN);
    throw new MailtrixError('oauth_scope_missing', `the login grants more than reading mail${names.length > 0 ? `: ${names.join(', ')}` : ''}; remove these permissions from the app registration and log in again`);
  }
  if (!granted.some((scope) => normalized(scope) === normalized(required))) throw new MailtrixError('oauth_scope_missing', 'the login does not include the permission to read mail');
}
