import type { OriginalSelection } from '../app/write-services.ts';
import { usage } from './args.ts';

/** Places of attachments as a person writes them, counted from 1: `all` or `1,3`. Whether they exist is for the service to say. */
export function parsePlaces(value: string): OriginalSelection {
  if (value === 'all') return 'all';
  return value.split(',').map(parsePlace);
}

export function parsePlace(value: string): number {
  if (!/^[1-9]\d{0,3}$/.test(value)) throw usage('name attachments by their place, counted from 1, such as 1 or 1,3');
  return Number(value);
}
