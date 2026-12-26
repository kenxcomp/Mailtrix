import { z } from 'zod';
import type { OAuthProviderKind } from './enums.ts';
import { LIMITS } from './limits.ts';
import type { WritePolicy } from './writes.ts';

/** Frozen OAuth and vendor constants (plan 2, section 8). There is no setting for them: tests replace the HTTP transport. */

export const GMAIL_API = 'https://gmail.googleapis.com';
export const GRAPH_API = 'https://graph.microsoft.com';
export const TELEGRAM_API = 'https://api.telegram.org';
export const FEISHU_HOSTS = ['open.feishu.cn', 'open.larksuite.com'] as const;
export const FEISHU_PATH_PREFIX = '/open-apis/bot/v2/hook/';

export const TENANT_KEYWORDS = ['common', 'consumers', 'organizations'] as const;
export const DEFAULT_TENANT = 'common';

export interface OAuthEndpoints { authorize: string; token: string; /** Microsoft only. */ deviceCode: string | null }

/** `tenant` must be valid already. Ignored for Google. */
export function oauthEndpoints(provider: OAuthProviderKind, tenant: string | null): OAuthEndpoints {
  if (provider === 'gmail') return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', deviceCode: null };
  const base = `https://login.microsoftonline.com/${tenant ?? DEFAULT_TENANT}/oauth2/v2.0`;
  return { authorize: `${base}/authorize`, token: `${base}/token`, deviceCode: `${base}/devicecode` };
}

export const OAUTH_SCOPES = {
  gmail: {
    requested: 'https://www.googleapis.com/auth/gmail.readonly',
    required: 'https://www.googleapis.com/auth/gmail.readonly',
    accepted: ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile'],
  },
  outlook: {
    requested: 'https://graph.microsoft.com/Mail.Read offline_access',
    required: 'Mail.Read',
    accepted: ['offline_access', 'openid', 'email', 'profile', 'User.Read'],
  },
} as const satisfies Record<OAuthProviderKind, { requested: string; required: string; accepted: readonly string[] }>;
/**
 * The scopes a login asks for under each policy, in this order. `read_only` is exactly the request of Phase 2.
 * A `read_only` account never asks for more (invariant I-22).
 */
const GOOGLE = 'https://www.googleapis.com/auth/';
const GRAPH = 'https://graph.microsoft.com/';
export const POLICY_SCOPES = {
  gmail: {
    read_only: [`${GOOGLE}gmail.readonly`], drafts_only: [`${GOOGLE}gmail.readonly`, `${GOOGLE}gmail.compose`],
    triage_actions: [`${GOOGLE}gmail.modify`], gated_send: [`${GOOGLE}gmail.modify`],
  },
  outlook: {
    read_only: [`${GRAPH}Mail.Read`, 'offline_access'], drafts_only: [`${GRAPH}Mail.ReadWrite`, 'offline_access'],
    triage_actions: [`${GRAPH}Mail.ReadWrite`, 'offline_access'], gated_send: [`${GRAPH}Mail.ReadWrite`, `${GRAPH}Mail.Send`, 'offline_access'],
  },
} as const satisfies Record<OAuthProviderKind, Record<WritePolicy, readonly string[]>>;
/** A granted scope that also counts as these, for the check of an answer. */
export const SCOPE_INCLUDES: Readonly<Record<string, readonly string[]>> = {
  [`${GOOGLE}gmail.modify`]: [`${GOOGLE}gmail.readonly`, `${GOOGLE}gmail.compose`],
  [`${GRAPH}Mail.ReadWrite`]: [`${GRAPH}Mail.Read`],
};

/** Removed from a scope name before a comparison without regard to case. */
export const GRAPH_SCOPE_PREFIX = 'https://graph.microsoft.com/';

/** Provider-specific query parameters of the authorization URL. The common ones are in plan 2, section 8. */
export const AUTHORIZE_PARAMS = {
  gmail: { access_type: 'offline', prompt: 'consent' },
  outlook: { response_mode: 'query', prompt: 'select_account' },
} as const satisfies Record<OAuthProviderKind, Record<string, string>>;

/** Hosts a device-code address may have: `https`, no port, no user info. */
export const DEVICE_CODE_HOSTS = ['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com', 'login.microsoft.com'] as const;

/** The JSON inside the Keychain bundle of an OAuth account. */
export const tokenBundleSchema = z.strictObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  /** Epoch milliseconds. */
  expires_at: z.number().int(),
  scopes: z.array(z.string().min(1)),
  /** Google only. */
  client_secret: z.string().min(1).nullable(),
});
export type TokenBundle = z.infer<typeof tokenBundleSchema>;

/** The JSON of `--secrets-stdin`, and inside the Keychain bundle of a channel. */
const urlSecretSchema = z.strictObject({ url: z.string().min(1).max(LIMITS.channelUrlMaxChars), secret: z.string().min(1).max(LIMITS.secretMaxBytes).optional() });
export const channelSecretSchemas = {
  webhook: urlSecretSchema,
  feishu: urlSecretSchema,
  telegram: z.strictObject({ token: z.string().regex(/^\d{1,20}:[A-Za-z0-9_-]{10,200}$/) }),
} as const;
export type UrlSecret = z.infer<typeof urlSecretSchema>;
export type TelegramSecret = z.infer<(typeof channelSecretSchemas)['telegram']>;
