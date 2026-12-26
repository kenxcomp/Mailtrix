import { singleLine } from '../content/boundary.ts';
import type { ChannelContent, OAuthProviderKind, SecurityLevel, Severity } from '../domain/contracts/enums.ts';
import type { NoticeTopic } from '../domain/contracts/writes.ts';
import type { NotificationPayload } from '../domain/types.ts';

const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 240;
const MAX_SUBJECT_CHARS = 120;

const WARNINGS: Record<SecurityLevel, string> = { none: '', suspicious: '⚠️ Suspicious: ', high: '⛔️ Dangerous: ' };

/** Structurally what the notification storage returns from a claim. */
export type ClaimedNotice = { id: number; key: string; severity: Severity; accountId: string; accountLabel: string; createdAt: Date } & (
  | { kind: 'message'; subject: string; fromName: string | null; fromAddress: string | null; summary: string; level: SecurityLevel }
  | { kind: 'storm'; suppressed: number }
  /** A notice about writes. `messages` holds the newest ids. */
  | { kind: 'topic'; topic: NoticeTopic; count: number; messages: number[] }
  | { kind: 'system'; problem: 'auth_failed' | 'credential_missing'; provider: 'imap' | OAuthProviderKind });

/** Mail text becomes one bounded, sanitized line per field, and only as much of it as `content` allows. Only `urgent` makes a sound. */
export function formatNotification(notice: ClaimedNotice, content: ChannelContent): NotificationPayload {
  const { title, body } = texts(notice, content);
  return {
    id: notice.key, kind: notice.kind === 'topic' ? 'system' : notice.kind, severity: notice.severity,
    title: singleLine(title, MAX_TITLE_CHARS), body: singleLine(body, MAX_BODY_CHARS), sound: notice.severity === 'urgent',
    accountId: notice.accountId, accountLabel: notice.accountLabel, createdAt: notice.createdAt,
  };
}

function texts(notice: ClaimedNotice, content: ChannelContent): { title: string; body: string } {
  switch (notice.kind) {
    case 'message': {
      if (content === 'minimal') return { title: `Mailtrix: ${notice.accountLabel}`, body: `New ${notice.severity} mail` };
      const address = notice.fromAddress ?? 'unknown sender';
      // A name alone could imitate someone, so a doubtful mail always shows its address.
      const sender = !notice.fromName ? address : notice.level === 'none' ? notice.fromName : `${notice.fromName} (${address})`;
      const subject = singleLine(notice.subject, MAX_SUBJECT_CHARS) || '(no subject)';
      const summary = singleLine(notice.summary, MAX_BODY_CHARS);
      return { title: `${WARNINGS[notice.level]}${sender}`, body: content === 'metadata' || summary === '' || summary === subject ? subject : `${subject} — ${summary}` };
    }
    case 'storm':
      return { title: `Mailtrix: ${notice.accountLabel}`, body: `${notice.suppressed} more ${notice.suppressed === 1 ? 'message' : 'messages'} arrived without a notification.` };
    case 'topic':
      return { title: `Mailtrix: ${notice.accountLabel}`, body: topicText(notice) };
    case 'system':
      return {
        title: `Mailtrix: ${notice.accountLabel} stopped syncing`,
        body: notice.provider !== 'imap' ? `The login ${notice.problem === 'auth_failed' ? 'is no longer valid' : 'is missing in the Keychain'}. Run "mailtrix account reauth".`
          : notice.problem === 'auth_failed' ? 'The mail server rejected the login. Run "mailtrix account set-password" or "mailtrix account resume".'
          : 'The password is missing in the Keychain. Run "mailtrix account set-password".',
      };
  }
}

function topicText({ topic, count, messages }: Extract<ClaimedNotice, { kind: 'topic' }>): string {
  const one = count === 1;
  if (topic === 'approval_waiting') return `${count} ${one ? 'request waits' : 'requests wait'} for your approval: mailtrix approval list`;
  const ids = messages.length === 0 ? '' : ` (${messages.length < count ? 'newest ' : ''}${messages.length === 1 ? 'id' : 'ids'} ${messages.join(', ')})`;
  return topic === 'quarantined' ? `${count} ${one ? 'message was' : 'messages were'} moved to Junk${ids}`
    : `${count} suspicious ${one ? 'message' : 'messages'} could not be moved to Junk${ids}`;
}
