import type { Redactor } from '../credentials/redactor.ts';
import type { OAuthProviderKind } from '../domain/contracts/enums.ts';
import { GRAPH_SCOPE_PREFIX, OAUTH_SCOPES, POLICY_SCOPES, SCOPE_INCLUDES } from '../domain/contracts/oauth.ts';
import { policyCovers, type WritePolicy } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';

const MAX_SHOWN = 5;
const SHOWABLE = /^[A-Za-z0-9:/._-]{1,100}$/;

const normalized = (scope: string): string => {
  const lower = scope.toLowerCase();
  const prefix = GRAPH_SCOPE_PREFIX.toLowerCase();
  return lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
};
const INCLUDES = new Map(Object.entries(SCOPE_INCLUDES).map(([scope, included]) => [normalized(scope), included.map(normalized)]));
/** The scopes and everything that they include. */
const reach = (scopes: readonly string[]): Set<string> => new Set(scopes.map(normalized).flatMap((scope) => [scope, ...(INCLUDES.get(scope) ?? [])]));

/** What a login or refresh asks for. The only place that turns a policy into a request (invariant I-22). */
export const requestedScopes = (provider: OAuthProviderKind, policy: WritePolicy): string => POLICY_SCOPES[provider][policy].join(' ');

/** Whether everything that the policy needs was granted. The accepted names of Phase 2 say nothing about mail and may be missing in an answer. */
export function coversPolicy(provider: OAuthProviderKind, granted: readonly string[], policy: WritePolicy): boolean {
  const held = reach(granted);
  const accepted = new Set(OAUTH_SCOPES[provider].accepted.map(normalized));
  return POLICY_SCOPES[provider][policy].map(normalized).every((scope) => held.has(scope) || accepted.has(scope));
}

/** The granted scopes that this policy does not need. */
export function beyondPolicy(provider: OAuthProviderKind, granted: readonly string[], policy: WritePolicy): string[] {
  const allowed = new Set([...reach(POLICY_SCOPES[provider][policy]), ...OAUTH_SCOPES[provider].accepted.map(normalized)]);
  return granted.filter((scope) => !allowed.has(normalized(scope)));
}

export const higherPolicy = (a: WritePolicy, b: WritePolicy): WritePolicy => (policyCovers(a, b) ? a : b);

/** `needed`: every scope of this policy. `agreed`: nothing beyond this one, the highest that the user agreed to. */
export interface ScopeBounds { needed: WritePolicy; agreed: WritePolicy }

/**
 * A list of allowed scopes also stops write scopes nobody thought of. The names come from the server, which could repeat
 * a secret there. `redactor` knows those of this login.
 */
export function checkScopes(provider: OAuthProviderKind, granted: readonly string[], { needed, agreed }: ScopeBounds, redactor: Redactor): void {
  const upper = higherPolicy(needed, agreed);
  const extra = beyondPolicy(provider, granted, upper);
  if (extra.length > 0) {
    const names = extra.filter((scope) => SHOWABLE.test(scope) && redactor.redact(scope) === scope).slice(0, MAX_SHOWN);
    const limit = upper === 'read_only' ? 'reading mail' : `the write policy ${upper} needs`;
    throw new MailtrixError('oauth_scope_missing', `the login grants more than ${limit}${names.length > 0 ? `: ${names.join(', ')}` : ''}; remove these permissions from the app registration and log in again`);
  }
  if (!coversPolicy(provider, granted, needed)) {
    throw new MailtrixError('oauth_scope_missing', needed === 'read_only' ? 'the login does not include the permission to read mail' : `the login does not include all permissions of the write policy ${needed}`);
  }
}
