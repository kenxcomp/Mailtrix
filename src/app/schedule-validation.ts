import { cleanText } from '../compose/text.ts';
import { CATCH_UP_MODES, SCHEDULE_KINDS, type ScheduleKind } from '../domain/contracts/hub-names.ts';
import { scheduleIdSchema } from '../domain/contracts/hub-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { NATIVE_CHANNEL_ID } from '../domain/contracts/settings.ts';
import { parseCron } from '../schedule/cron.ts';
import { isZone } from '../schedule/zone.ts';
import type { StoredSchedule } from '../storage/schedules.ts';
import type { NewSchedule } from './hub-services.ts';
import { check, oneOf, text, wholeNumber } from './validation.ts';

const TITLES: Record<ScheduleKind, string> = { briefing: 'Briefing', followups: 'Followups', digest: 'Digest', custom: 'Custom' };

/** Everything that can be said without the database. `here` is the zone of the computer. */
export function validSchedule(input: NewSchedule, here: string, now: number): StoredSchedule {
  check(scheduleIdSchema.safeParse(input.id).success, 'the schedule id must have 1 to 64 characters from a-z, 0-9 and -');
  const kind = oneOf(SCHEDULE_KINDS, input.kind, 'the kind of schedule');
  const { timezone = null, unansweredDays, always } = input;
  check(timezone === null || isZone(timezone), 'the time zone is not known; use a name such as Europe/Berlin');
  check(unansweredDays === undefined || kind === 'followups', 'unanswered days are only possible for followups');
  check(kind !== 'custom' || input.prompt !== undefined, 'a custom report needs a prompt');
  return {
    id: input.id, kind, title: text(input.title ?? TITLES[kind], 'the title', LIMITS.scheduleTitleMaxChars), timezone, cron: parseCron(input.cron, timezone ?? here, now).expression,
    prompt: input.prompt === undefined ? null : validPrompt(input.prompt),
    accountIds: input.accountIds === undefined ? null : named(input.accountIds, 'account'), channelIds: named(input.channelIds ?? [NATIVE_CHANNEL_ID], 'channel'),
    options: {
      ...(unansweredDays === undefined ? {} : { unanswered_days: wholeNumber(unansweredDays, 1, LIMITS.unansweredDaysMax - 1, 'the number of unanswered days') }), ...(always ? { always } : {}),
    },
    catchUp: oneOf(CATCH_UP_MODES, input.catchUp ?? 'latest', 'the way to catch up'), enabled: true, cursorAt: now,
  };
}

/** An empty list would look like all of them. */
function named(ids: readonly string[], what: string): string[] {
  check(ids.length > 0, `the report needs at least one ${what}`);
  return [...new Set(ids)];
}

function validPrompt(prompt: string): string {
  const clean = cleanText(prompt).trim();
  check(clean !== '' && clean.length <= LIMITS.schedulePromptMaxChars, `the prompt must have 1 to ${LIMITS.schedulePromptMaxChars} characters`);
  return clean;
}
