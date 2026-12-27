import { notImplemented } from '../domain/errors.ts';
import type { LocalZone } from '../domain/ports.ts';

/** Reads the link `/etc/localtime`, because a process keeps the zone that it started with, and falls back to `Intl`. */
export const systemZone: LocalZone = () => notImplemented('the zone of the computer');

/** A local time to the minute, without a zone. `month` counts from 1. */
export interface LocalTime { year: number; month: number; day: number; hour: number; minute: number }

/** Whether `Intl` knows this name. */
export function isZone(_name: string): boolean { return notImplemented('zone names'); }

/** What a clock in this zone shows at this instant. */
export function localTimeAt(_instant: number, _zone: string): LocalTime { return notImplemented('local time'); }

/** The instant of a local time. One that the zone skips moves forward by the length of the gap, and of one that occurs twice it is the first. */
export function instantOf(_time: LocalTime, _zone: string): number { return notImplemented('instants'); }
