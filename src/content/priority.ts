import type { Priority } from '../domain/contracts/enums.ts';

type Values = ReadonlyMap<string | undefined, Priority>;
const NAMES: Values = new Map([['high', 'high'], ['normal', 'normal'], ['low', 'low']]);
const NUMBERS: Values = new Map([['1', 'high'], ['2', 'high'], ['3', 'normal'], ['4', 'low'], ['5', 'low']]);
const X400: Values = new Map([['urgent', 'high'], ['normal', 'normal'], ['non-urgent', 'low']]);

/** What the sender claims, or null. The first header with a known value decides (plan 2, section 8). */
export function readPriority(raw: (name: string) => string[]): Priority | null {
  const known = (name: string, values: Values, pattern: RegExp) => raw(name)
    .map((value) => values.get(pattern.exec(value.trim().toLowerCase())?.[1])).find((value) => value !== undefined);
  return known('importance', NAMES, /^([a-z]+)$/) ?? known('x-priority', NUMBERS, /^([1-5])(?!\d)/) ?? known('priority', X400, /^([a-z-]+)$/) ?? null;
}
