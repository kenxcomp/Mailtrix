import { notImplemented } from '../domain/errors.ts';

/** A parsed expression. Only the functions below look into it. */
export interface Cron { readonly expression: string }

/**
 * Five fields or a macro (plan 4A, section 6.3). `invalid_input` for anything else, and in this zone for an expression
 * without a time in the next `LIMITS.cronSearchYears` years or with two times that are too close.
 */
export function parseCron(_expression: string, _zone: string, _now: number): Cron { return notImplemented('cron expressions'); }

/** The first slot after this instant, or null if there is none in the next `LIMITS.cronSearchYears` years. */
export function nextSlot(_cron: Cron, _zone: string, _after: number): number | null { return notImplemented('the next slot'); }

/** The newest slot after `after` and not after `now`, and how many earlier ones lie between, or null. Its cost does not grow with the time between. */
export function latestSlot(_cron: Cron, _zone: string, _after: number, _now: number): { slot: number; missed: number } | null { return notImplemented('the latest slot'); }
