import { linksIn } from '../compose/links.ts';
import { cutUnits, singleLine } from '../content/boundary.ts';
import type { ChannelContent } from '../domain/contracts/enums.ts';
import type { ScheduleKind } from '../domain/contracts/hub-names.ts';
import { isNothing, type MailHead, type SectionItems } from '../schedule/items.ts';
import { countLine, groupTitle, headLine, othersLine, raisedLines, syncLine } from '../schedule/section.ts';

/** The report of one account, as far as it is stored. */
export interface PartText {
  label: string; text: string; items: SectionItems;
  /** By message id. Mail that is gone is not named. */
  heads: ReadonlyMap<number, MailHead>;
  listNames: ReadonlyMap<number, string>;
}

const MARK = ' […]';

/** One line of a report. Web addresses go, because a chat makes links of them that nobody has checked. */
export function safeLine(line: string): string {
  let safe: string = singleLine(line, Infinity).trimEnd();
  for (const link of linksIn(safe).sort((a, b) => b.length - a.length)) safe = safe.replaceAll(link, '[link]');
  return safe;
}

/** The lines about one account, as much as a channel with this content may show. */
export function partLines({ label, text, items, heads, listNames }: PartText, kind: ScheduleKind, content: ChannelContent, zone: string): string[] {
  const title = singleLine(label, Infinity).trimEnd();
  const about = isNothing(items) ? 'nothing new' : countLine(kind, items);
  if (content === 'full') return [`${title}:`, ...(text !== '' ? text.split('\n') : isNothing(items) ? ['Nothing new.'] : [`Nothing noteworthy: ${about}.`]).map(safeLine)].filter((line) => line !== '');
  const named = new Set(items.groups.flatMap(({ ids }) => ids));
  const raised = items.byRule.ids.flatMap((id) => { const head = heads.get(id); return head && !named.has(id) ? [head] : []; });
  return [
    `${title}: ${about}`,
    ...(content === 'minimal' ? [] : [...items.groups.flatMap((group) => [
      ...(group.kind === 'mail' ? [] : [safeLine(groupTitle(group, listNames))]), ...group.ids.flatMap((id) => { const head = heads.get(id); return head ? [`- ${safeLine(headLine(head))}`] : []; }),
    ]), ...othersLine(items), ...raisedLines(raised, items).map(safeLine)]),
    ...(items.lastSync === undefined ? [] : [syncLine(items.lastSync, zone)]),
  ];
}

/** Cut to `room` characters, with a mark. Between words if there is a gap near, because the rest of a word can look like an address. */
export function cutMarked(text: string, room: number): string {
  return text.length <= room ? text : `${cutUnits(text, Math.max(0, room - MARK.length)).replace(/\s\S{0,40}$/u, '').trimEnd()}${MARK}`.slice(0, room);
}

/** Shares `room` equally among the texts. What one does not need goes to the others. */
export function shareRoom(texts: readonly string[], separator: string, room: number): string {
  let left = room - separator.length * (texts.length - 1);
  const shares = new Map<number, number>();
  // The shortest first, so that what it leaves over is known when a longer one gets its share.
  const order = texts.map((text, index) => ({ index, length: text.length })).sort((a, b) => a.length - b.length);
  for (const [done, { index, length }] of order.entries()) {
    const share = Math.min(length, Math.max(0, Math.floor(left / (order.length - done))));
    shares.set(index, share);
    left -= share;
  }
  return texts.map((text, index) => cutMarked(text, shares.get(index)!)).join(separator);
}
