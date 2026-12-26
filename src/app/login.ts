import type { Secret } from '../domain/secret.ts';

/** What the user has to open or type to log in. Holds no secret. */
export type LoginPrompt =
  | { kind: 'url'; url: string }
  | { kind: 'device_code'; userCode: string; verificationUri: string; expiresAt: Date };

/**
 * How one OAuth login talks to the user. The caller owns the terminal and the browser. Every wait (the loopback
 * listener, the poll interval, the deadline) runs on the clock of the services. A login that is declined, refused or
 * ended by `signal` fails with `oauth_failed`, one that nobody finishes in time with `timeout`.
 */
export interface OAuthLogin {
  /** `device_code` only for `outlook`, otherwise `invalid_input`. */
  method: 'loopback' | 'device_code';
  /** Called once, when the loopback listener is ready or the code is known. Its result is not waited for. */
  prompt: (prompt: LoginPrompt) => void;
  /**
   * The Google client secret; null for none. Called at most once and before `prompt`: for a new `gmail` account always,
   * for `reauth` only when `replaceClientSecret` is set or the stored bundle cannot be read any more.
   */
  clientSecret?: () => Promise<Secret | null>;
  replaceClientSecret?: boolean;
  /** Ends the login. */
  signal?: AbortSignal;
}
