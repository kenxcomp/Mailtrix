import { linksIn } from '../compose/links.ts';
import { cutUnits, singleLine } from '../content/boundary.ts';
import type { ChannelContent } from '../domain/contracts/enums.ts';
import type { ScheduleKind } from '../domain/contracts/hub-names.ts';
import { isNothing, type MailHead, type SectionItems } from '../schedule/items.ts';
import { countLine, groupTitle, hasHardFacts, headLine, programFacts, syncLine, type ProgramFacts } from '../schedule/section.ts';

/** The report of one account, as far as it is stored. */
export interface PartText {
  label: string; text: string; items: SectionItems;
  /** By message id. Mail that is gone is not named. */
  heads: ReadonlyMap<number, MailHead>;
  listNames: ReadonlyMap<number, string>;
}

const MARK = ' […]';
/** With less, a piece of the text and a piece of the names would both say nothing. */
const MIN_SHARED_CHARS = 60;

/** One line of a report. Web addresses go, because a chat makes links of them that nobody has checked. */
export function safeLine(line: string): string {
  let safe: string = singleLine(line, Infinity).trimEnd();
  for (const link of linksIn(safe).sort((a, b) => b.length - a.length)) safe = safe.replaceAll(link, '[link]');
  return safe;
}

/** What a channel with this content may show of one account. */
export interface ShownPart extends ProgramFacts { title: string; detail: string[] }

export function shownPart({ label, text, items, heads, listNames }: PartText, kind: ScheduleKind, content: ChannelContent, zone: string): ShownPart {
  const title = singleLine(label, Infinity).trimEnd();
  const about = isNothing(items) ? 'nothing new' : countLine(kind, items);
  const safe = (lines: readonly string[]) => lines.map(safeLine).filter((line) => line !== '');
  // The title of a minimal report has its counts already. Only a gap of the sync is not among them.
  if (content === 'minimal') return { title: `${title}: ${about}`, detail: [], counts: syncLine(items, zone), names: [] };
  const facts = programFacts(kind, items, heads, zone);
  const [counts, names] = [safe(facts.counts), safe(facts.names)];
  if (content === 'full') return { title: `${title}:`, detail: safe(text === '' ? emptyText(items, about) : text.split('\n')), counts, names };
  const headsOf = (ids: readonly number[]) => ids.flatMap((id) => heads.get(id) ?? []);
  const detail = items.groups.flatMap((group) => [...(group.kind === 'mail' ? [] : [groupTitle(group, listNames)]), ...headsOf(group.ids).map((head) => `- ${headLine(head)}`)]);
  return { title: `${title}: ${about}`, detail: safe(detail), counts, names };
}

/** Unless the facts of the program already say what there is. */
const emptyText = (items: SectionItems, about: string): string[] =>
  (isNothing(items) ? ['Nothing new.'] : items.total === 0 || hasHardFacts(items) ? [] : [`Nothing noteworthy: ${about}.`]);

/** Cut to `room` characters, with a mark. Between words if there is a gap near, because the rest of a word can look like an address. */
function cutMarked(text: string, room: number): string {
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

/** The accounts share the room. In each the counts of the program stay whole, and what is left is shared by the text before and the names after them. */
export function reportText(parts: readonly ShownPart[], separator: string, room: number): string {
  const blocks = parts.map((part) => ({ title: part.title, detail: part.detail.join('\n'), counts: part.counts.join('\n'), names: part.names.join('\n') }));
  const shares = sharesOf(blocks.map(({ title, detail, counts, names }) => stacked(title, detail, counts, names).length), room - separator.length * (parts.length - 1));
  return blocks.map(({ title, detail, counts, names }, index) => {
    const share = shares[index]!;
    const whole = stacked(title, detail, counts, names);
    if (whole.length <= share) return whole;
    const left = share - stacked(title, counts).length - [detail, names].filter((text) => text !== '').length;
    if (left < MIN_SHARED_CHARS) return cutMarked(stacked(title, counts, detail, names), share);
    const [forDetail, forNames] = sharesOf([detail.length, names.length], left);
    return stacked(title, cutMarked(detail, forDetail!), counts, cutMarked(names, forNames!));
  }).join(separator);
}
const stacked = (...texts: string[]): string => texts.filter((text) => text !== '').join('\n');
