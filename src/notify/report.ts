import { singleLine } from '../content/boundary.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { ScheduleKind } from '../domain/contracts/hub-names.ts';
import type { ChannelConfig, NotificationPayload } from '../domain/types.ts';
import { cutMarked, partLines, shareRoom, type PartText } from './report-text.ts';

/** As for alerts. */
const MAX_TITLE_CHARS = 120;
const MAX_NATIVE_CHARS = 240;

export interface ReportNotice { runId: number; scheduleId: string; title: string; kind: ScheduleKind; createdAt: Date; parts: PartText[]; /** Of the schedule. */ zone: string }

/** The one message for a channel, with only as much text as the channel may have. It makes no sound and belongs to no account. */
export function formatReport({ runId, scheduleId, title, kind, createdAt, parts, zone }: ReportNotice, channel: ChannelConfig): NotificationPayload {
  const heading = singleLine(title, MAX_TITLE_CHARS);
  const texts = parts.map((part) => partLines(part, kind, channel.content, zone).join('\n'));
  return {
    id: `report:${runId}:${channel.id}`, kind: 'report', severity: 'important', title: heading, body: channel.kind === 'native' ? nativeLine(texts, scheduleId) : shareRoom(texts, '\n\n', roomIn(channel) - heading.length - 1),
    sound: false, accountId: null, accountLabel: null, createdAt,
  };
}

/** The title and a line break count too, because a chat gets one text. */
const roomIn = ({ kind }: ChannelConfig): number => (kind === 'webhook' ? LIMITS.reportWebhookMaxChars : LIMITS.reportChatMaxChars);

/** One line, and where to read the rest. */
function nativeLine(texts: readonly string[], scheduleId: string): string {
  const command = ` mailtrix schedule show ${scheduleId}`;
  return `${cutMarked(singleLine(texts.join(' '), Infinity).trimEnd(), MAX_NATIVE_CHARS - command.length)}${command}`;
}
