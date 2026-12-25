/** Documented settings. None holds a secret. Tests that spawn a process must set all of them. */
export const ENV = {
  home: 'MAILTRIX_HOME',
  /** Keychain file used for every operation. It must exist before every call. */
  keychain: 'MAILTRIX_KEYCHAIN',
  /** `macos` (default), `none`, or `file:<path>` (JSON lines of FileNotificationLine, mode 0600). */
  notifier: 'MAILTRIX_NOTIFIER',
  /** Target of `daemon install`. When set, launchctl is never called. */
  launchAgentsDir: 'MAILTRIX_LAUNCH_AGENTS_DIR',
} as const;

export const KEYCHAIN_SERVICE = 'com.mailtrix.credentials';
export const LAUNCH_AGENT_LABEL = 'com.mailtrix.daemon';

/** File names inside the Mailtrix home. */
export const HOME_FILES = {
  database: 'mailtrix.db',
  daemonLock: 'daemon.lock.db',
  credentialLock: 'credentials.lock.db',
} as const;

export const ICLOUD_PRESET = { host: 'imap.mail.me.com', port: 993, tlsMode: 'tls' } as const;

/** One line written by the `file:` notifier. */
export interface FileNotificationLine {
  kind: 'message' | 'storm' | 'system';
  severity: string;
  title: string;
  body: string;
  sound: boolean;
}
