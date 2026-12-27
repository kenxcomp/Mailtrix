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

/** What a channel with this content may show of one account. `facts` are written by the program. */
export interface ShownPart { title: string; detail: string[]; facts: string[] }

export function shownPart({ label, text, items, heads, listNames }: PartText, kind: ScheduleKind, content: ChannelContent, zone: string): ShownPart {
  const title = singleLine(label, Infinity).trimEnd();
  const about = isNothing(items) ? 'nothing new' : countLine(kind, items);
  if (content === 'full') {
    const lines = text === '' ? [isNothing(items) ? 'Nothing new.' : `Nothing noteworthy: ${about}.`] : text.split('\n');
    const end = text === '' ? lines.length : lines.length - items.factLines;
    const safe = (some: readonly string[]) => some.map(safeLine).filter((line) => line !== '');
    return { title: `${title}:`, detail: safe(lines.slice(0, end)), facts: safe(lines.slice(end)) };
  }
  const synced = items.lastSync === undefined ? [] : [syncLine(items.lastSync, zone)];
  if (content === 'minimal') return { title: `${title}: ${about}`, detail: [], facts: synced };
  const headsOf = (ids: readonly number[]) => ids.flatMap((id) => heads.get(id) ?? []);
  return {
    title: `${title}: ${about}`,
    detail: [...items.groups.flatMap((group) => [...(group.kind === 'mail' ? [] : [safeLine(groupTitle(group, listNames))]), ...headsOf(group.ids).map((head) => `- ${safeLine(headLine(head))}`)]), ...othersLine(items)],
    facts: [...synced, ...raisedLines(headsOf(items.byRule.ids), items).map(safeLine)],
  };
}

/** Cut to `room` characters, with a mark. Between words if there is a gap near, because the rest of a word can look like an address. */
export function cutMarked(text: string, room: number): string {
  return text.length <= room ? text : `${cutUnits(text, Math.max(0, room - MARK.length)).replace(/\s\S{0,40}$/u, '').trimEnd()}${MARK}`.slice(0, room);
}

/** Shares `room` equally among texts of these lengths. What one does not need goes to the others. */
function sharesOf(lengths: readonly number[], room: number): number[] {
  let left = room;
  const shares: number[] = [];
  // The shortest first, so that what it leaves over is known when a longer one gets its share.
  const order = lengths.map((length, index) => ({ index, length })).sort((a, b) => a.length - b.length);
  for (const [done, { index, length }] of order.entries()) {
    const share = Math.min(length, Math.max(0, Math.floor(left / (order.length - done))));
    shares[index] = share;
    left -= share;
  }
  return shares;
}

export function shareRoom(texts: readonly string[], separator: string, room: number): string {
  const shares = sharesOf(texts.map(({ length }) => length), room - separator.length * (texts.length - 1));
  return texts.map((text, index) => cutMarked(text, shares[index]!)).join(separator);
}

/** The accounts share the room, and in each the facts share it with the rest, so a long list or answer never pushes them out. */
export function reportText(parts: readonly ShownPart[], separator: string, room: number): string {
  const blocks = parts.map(({ title, detail, facts }) => ({ title, rest: [detail.join('\n'), facts.join('\n')].filter((text) => text !== '') }));
  const shares = sharesOf(blocks.map(({ title, rest }) => [title, ...rest].join('\n').length), room - separator.length * (parts.length - 1));
  return blocks.map(({ title, rest }, index) => {
    const own = shares[index]! - title.length - 1;
    return rest.length === 0 || own < rest.length * (MARK.length + 1) ? cutMarked([title, ...rest].join('\n'), shares[index]!) : `${title}\n${shareRoom(rest, '\n', own)}`;
  }).join(separator);
}
