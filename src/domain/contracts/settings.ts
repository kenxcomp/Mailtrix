/** Documented settings. None holds a secret. Tests that spawn a process must set all of them. */
export const ENV = {
  home: 'MAILTRIX_HOME',
  /** Keychain file used for every operation. It must exist before every call. */
  keychain: 'MAILTRIX_KEYCHAIN',
  /** `macos` (default), `none`, or `file:<path>` (JSON lines of FileNotificationLine, mode 0600). */
  notifier: 'MAILTRIX_NOTIFIER',
  /** Target of `daemon install`. When set, launchctl is never called. */
  launchAgentsDir: 'MAILTRIX_LAUNCH_AGENTS_DIR',
  /** Folder with the instance and token file of Kenotex. The default is `KENOTEX_DEFAULT_DIR` in the user's home. */
  kenotexDir: 'MAILTRIX_KENOTEX_DIR',
} as const;

export const KEYCHAIN_SERVICE = 'com.mailtrix.credentials';
export const LAUNCH_AGENT_LABEL = 'com.mailtrix.daemon';

/** File names inside the Mailtrix home. */
export const HOME_FILES = {
  database: 'mailtrix.db',
  daemonLock: 'daemon.lock.db',
  credentialLock: 'credentials.lock.db',
  /** Copy of the Phase 1 database, made before its upgrade and kept for `LIMITS.backupKeepMs`. */
  upgradeBackup: 'mailtrix.v1.backup.db',
  /** The same for a Phase 2 database. Both can exist. */
  upgradeBackupV2: 'mailtrix.v2.backup.db',
  /** The same for a Phase 3 database. */
  upgradeBackupV3: 'mailtrix.v3.backup.db',
  /** The same for a Phase 4A database. */
  upgradeBackupV4: 'mailtrix.v4.backup.db',
  /** The user's standing instructions. */
  instructions: 'MAILTRIX.md',
  /** Folder, mode 0700. Each file is named by the SHA-256 of its bytes. */
  attachments: 'attachments',
} as const;

export const ICLOUD_PRESET = { host: 'imap.mail.me.com', port: 993, tlsMode: 'tls' } as const;
/** Used without `account set-smtp` by every account whose IMAP host is that of `ICLOUD_PRESET`. The user name is the full address. */
export const ICLOUD_SMTP_PRESET = { host: 'smtp.mail.me.com', port: 587, tlsMode: 'starttls' } as const;

/** Relative to the user's home. */
export const KENOTEX_DEFAULT_DIR = 'Library/Containers/com.kenxcomp.kenotex/Data/Library/Application Support/Kenotex';
export const KENOTEX_FILES = { instance: 'local-http-instance.json', token: 'local-http-token' } as const;
export const KENOTEX_MIN_API_VERSION = 5;

/** Stored as the channel of every notification shown on this computer, whatever `MAILTRIX_NOTIFIER` says. */
export const NATIVE_CHANNEL_ID = 'native';
/** Section filter and assignment that mean "no section". Never a section id. */
export const NO_SECTION = 'none';

/** One line written by the `file:` notifier. */
export interface FileNotificationLine {
  kind: 'message' | 'storm' | 'system' | 'report';
  severity: string;
  title: string;
  body: string;
  sound: boolean;
}
