import { randomUUID } from 'node:crypto';
import type { SourceMessage } from '../compose/source.ts';
import { cleanLine } from '../compose/text.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { KENOTEX_DATE } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';

/** What a user or an agent named. The MCP process uses this module. */
export interface ItemValues { kind?: 'todo' | 'event'; title?: string; deadline?: string; start?: string; end?: string }
/** A finished todo or event. */
export interface Item { kind: 'todo' | 'event'; title: string; deadline: string | null; start: string | null; end: string | null }

/** The item from given values. Without a title the subject is one. */
export function givenItem({ kind, title, deadline, start, end }: ItemValues, subject: string, now: number): Item {
  const item: Item = {
    kind: kind ?? (start !== undefined || end !== undefined ? 'event' : 'todo'), title: titleOf(title ?? '') || titleFrom(subject),
    deadline: deadline ?? null, start: start ?? null, end: end ?? null,
  };
  const problem = title !== undefined && titleOf(title) === '' ? 'the title is empty' : problemOf(item, now);
  if (problem) throw new MailtrixError('invalid_input', problem);
  return item;
}

export const titleOf = (text: string): string => cleanLine(text, LIMITS.kenotexTitleMaxChars);
/** For a proposal that nobody gave a title. */
export const titleFrom = (subject: string): string => titleOf(subject) || '(no subject)';

/** Why Kenotex could not create the item, or null. */
export function problemOf({ kind, deadline, start, end }: Item, now: number): string | null {
  if (kind === 'todo') {
    if (start !== null || end !== null) return 'a todo has a deadline, not a start and an end';
    return deadline === null || isDate(deadline, now) ? null : 'the deadline is not a valid date';
  }
  if (deadline !== null) return 'an event has a start and an end, not a deadline';
  if (start === null || end === null) return 'an event needs a start and an end';
  if (!isDate(start, now) || !isDate(end, now)) return 'the start or the end is not a valid date';
  if (isAllDay(start) !== isAllDay(end)) return 'give the start and the end both with a time or both without one';
  // Both have the same form, in which the order of the text is that of the time.
  return end < start ? 'the end is before the start' : null;
}

export const isAllDay = (date: string): boolean => date.length === 'yyyy-MM-dd'.length;

/** A day of the calendar, near enough to be meant. */
function isDate(value: string, now: number): boolean {
  if (!KENOTEX_DATE.test(value)) return false;
  const iso = `${value.slice(0, 10)}T${value.slice(11) || '00:00'}:00.000Z`;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== iso) return false;
  const limit = (years: number) => new Date(now).setUTCFullYear(new Date(now).getUTCFullYear() + years);
  return at.getTime() >= limit(-LIMITS.kenotexDateRangeYears) && at.getTime() <= limit(LIMITS.kenotexDateRangeYears);
}

/** Found again by its marker if the answer to the creation is lost. Nothing else of the mail is copied. */
export function describe({ fromAddress }: Pick<SourceMessage, 'fromAddress'>): string {
  return `From: ${cleanLine(fromAddress ?? '', LIMITS.outAddress) || 'an unknown sender'}\nmailtrix:${randomUUID()}`;
}
