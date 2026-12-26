import type { DatabaseSync } from 'node:sqlite';
import { readBundle } from '../credentials/bundle.ts';
import type { Redactor } from '../credentials/redactor.ts';
import { channelSecretSchemas, FEISHU_PATH_PREFIX, type TelegramSecret, type UrlSecret } from '../domain/contracts/oauth.ts';
import { MailtrixError } from '../domain/errors.ts';
import type { CredentialStore } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import type { ChannelConfig } from '../domain/types.ts';
import type { LoadedSecret } from '../notify/channels/index.ts';
import { partsOf } from '../storage/credential-refs.ts';

/** A shorter path holds no secret and would only damage other texts. */
const MIN_PATH_CHARS = 8;

/** Reads the secret of an outbound channel. A failure is `credential_missing` or `credential_unavailable`. */
export async function loadChannelSecret(deps: { db: DatabaseSync; credentials: CredentialStore; redactor: Redactor }, channel: ChannelConfig): Promise<LoadedSecret> {
  const { db, credentials, redactor } = deps;
  const { kind, credentialRef: ref } = channel;
  if (kind === 'native' || ref === null) throw new MailtrixError('invalid_input', 'the native channel has no secret');
  const parts = partsOf(db, ref);
  const secret: LoadedSecret = kind === 'telegram' ? { kind, value: await readBundle(credentials, ref, parts, channelSecretSchemas.telegram) }
    : { kind, value: await readBundle(credentials, ref, parts, channelSecretSchemas[kind]) };
  registerChannelSecret(redactor, channel.id, secret.value);
  return secret;
}

export function registerChannelSecret(redactor: Redactor, channelId: string, secret: UrlSecret | TelegramSecret): void {
  const register = (name: string, value: string) => redactor.register(new Secret(value), `channel:${channelId}:${name}`);
  if ('token' in secret) { register('token', secret.token); return; }
  register('url', secret.url);
  // The secret part of the address, for a text that names only the path.
  const { pathname, search } = new URL(secret.url);
  if (pathname.length + search.length >= MIN_PATH_CHARS) register('path', pathname + search);
  const token = pathname.startsWith(FEISHU_PATH_PREFIX) ? pathname.slice(FEISHU_PATH_PREFIX.length) : '';
  if (token.length >= MIN_PATH_CHARS) register('token', token);
  if (secret.secret !== undefined) register('secret', secret.secret);
}
