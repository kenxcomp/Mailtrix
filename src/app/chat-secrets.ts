import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { FeishuApi } from '../chat/feishu/api.ts';
import type { FeishuDeps } from '../chat/feishu/token.ts';
import { TelegramApi } from '../chat/telegram/api.ts';
import { readBundle } from '../credentials/bundle.ts';
import type { Redactor } from '../credentials/redactor.ts';
import { CHAT_HOSTS, DEFAULT_CHAT_HOST, type ChatBotKind, type ChatHost } from '../domain/contracts/chat-names.ts';
import { chatSecretSchemas } from '../domain/contracts/chat-schemas.ts';
import type { ErrorCode } from '../domain/contracts/enums.ts';
import type { Clock, CredentialStore, HttpTransport } from '../domain/ports.ts';
import { Secret } from '../domain/secret.ts';
import type { SendOutcome } from '../chat/transport.ts';
import { writeAudit } from '../storage/audit.ts';
import { partsOf } from '../storage/credential-refs.ts';
import type { BotRow } from '../storage/chat-bots.ts';
import type { ChatSecret } from './chat-services.ts';
import { REQUEST_TIMEOUT_MS } from './feed-sessions.ts';

/** Reads the secret of a bot. A failure is `credential_missing` or `credential_unavailable`. */
export async function loadChatSecret({ db, credentials, redactor }: { db: DatabaseSync; credentials: CredentialStore; redactor: Redactor }, bot: Pick<BotRow, 'id' | 'kind' | 'credentialRef'>): Promise<ChatSecret> {
  const parts = partsOf(db, bot.credentialRef);
  const secret = bot.kind === 'telegram' ? await readBundle(credentials, bot.credentialRef, parts, chatSecretSchemas.telegram) : await readBundle(credentials, bot.credentialRef, parts, chatSecretSchemas.feishu);
  registerChatSecret(redactor, bot.id, secret);
  return secret;
}

export function registerChatSecret(redactor: Redactor, botId: string, secret: ChatSecret): void {
  redactor.register(new Secret('token' in secret ? secret.token : secret.app_secret), `chat:${botId}:secret`);
}

/** The same for the same bot, however it was added. A hash, because the id of an app belongs to its secret. */
export const identityOf = (secret: ChatSecret): string => createHash('sha256').update('token' in secret ? `telegram:${secret.token.split(':')[0]}` : `feishu:${secret.app_id}`).digest('hex');

export type ChatApi = { kind: 'telegram'; api: TelegramApi } | { kind: 'feishu'; api: FeishuApi };
export function chatApi({ http, clock, redactor, timeoutMs = REQUEST_TIMEOUT_MS }: { http: HttpTransport; clock: Clock; redactor: Redactor; timeoutMs?: number }, bot: { id: string; kind: ChatBotKind; host: ChatHost | null }, secret: ChatSecret): ChatApi {
  if ('token' in secret) return { kind: 'telegram', api: new TelegramApi({ http, timeoutMs }, new Secret(secret.token)) };
  const register: FeishuDeps['register'] = (value, what) => redactor.register(value, `chat:${bot.id}:${what}`);
  return { kind: 'feishu', api: new FeishuApi({ http, timeoutMs, clock, register, app: secret, origin: CHAT_HOSTS[bot.host ?? DEFAULT_CHAT_HOST] }) };
}

/** One row for each message that was sent and each file that was loaded. Without the chat, the text and the name. */
export function auditRequest(db: DatabaseSync, actor: 'cli' | 'daemon', bot: Pick<BotRow, 'id' | 'kind'>, what: 'message' | 'file', result: { kind: SendOutcome['kind'] | 'loaded'; code?: ErrorCode }, now: number): void {
  const request = bot.kind === 'telegram' ? (what === 'message' ? 'telegram.sendMessage' : 'telegram.file') : what === 'message' ? 'feishu.send' : 'feishu.resource';
  writeAudit(db, { at: now, actor, event: 'chat.request', outcome: OUTCOMES[result.kind], detail: { bot: bot.id, request, ...(result.code === undefined ? {} : { code: result.code }) } });
}
const OUTCOMES = { sent: 'sent', loaded: 'done', unknown: 'unknown', retry: 'failed', rejected: 'rejected' } as const;
