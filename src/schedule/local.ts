import { localTimeAt } from './zone.ts';

/** `yyyy-MM-dd HH:mm` in this zone. */
export function localText(instant: number, zone: string): string {
  const { year, month, day, hour, minute } = localTimeAt(instant, zone);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${two(month)}-${two(day)} ${two(hour)}:${two(minute)}`;
}
