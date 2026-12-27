import { z } from 'zod';
import { CATCH_UP_MODES, DELIVERY_FAILURE_REASONS, DELIVERY_STATES, INSTRUCTION_ORIGINS, INSTRUCTION_PROBLEMS, RUN_REASONS, RUN_STATES, RUN_TRIGGERS, SCHEDULE_KINDS, SECTION_ENGINES } from './hub-names.ts';
import { LIMITS } from './limits.ts';
import { wrappedSchema } from './schemas.ts';

/** Stored and `--json` shapes of standing instructions and schedules (plan 4A, section 8). */

const id = z.string().min(1).max(64);
const epochMs = z.number().int();
/** Lower case letters, digits and dashes, as for a channel. */
export const scheduleIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);

/** `schedules.options_json`. A field that is missing has its default. */
export const scheduleOptionsSchema = z.strictObject({
  /** Only for `followups`: how old the newest mail of a thread is at least. */
  unanswered_days: z.number().int().min(1).max(LIMITS.unansweredDaysMax - 1).optional(),
  /** Sends a short message also when there is nothing to say. */
  always: z.boolean().optional(),
});
export type ScheduleOptions = z.infer<typeof scheduleOptionsSchema>;

/** The answer of a model to the question for one section. */
export const sectionAnswerSchema = z.strictObject({ noteworthy: z.boolean(), text: z.string().max(LIMITS.sectionAnswerMaxChars) });
export type SectionAnswer = z.infer<typeof sectionAnswerSchema>;

const run = z.strictObject({
  id, trigger: z.enum(RUN_TRIGGERS), state: z.enum(RUN_STATES), reason: z.enum(RUN_REASONS).nullable(),
  /** The time it belongs to. Null for one that was asked for by hand. */
  slot: epochMs.nullable(),
  /** Earlier times that were skipped because the computer slept or Mailtrix did not run. */
  missed: z.number().int(), created_at: epochMs, finished_at: epochMs.nullable(),
});
const sections = z.array(z.strictObject({
  account_id: id, engine: z.enum(SECTION_ENGINES), fallback_reason: z.string().nullable(), noteworthy: z.boolean(),
  /** Empty for an account with nothing to say. */
  text: wrappedSchema,
}));
const schedule = z.strictObject({
  id: scheduleIdSchema, title: z.string(), kind: z.enum(SCHEDULE_KINDS), cron: z.string(),
  /** Null: the zone of the computer at that moment. */
  timezone: z.string().nullable(),
  /** Null: every enabled account. */
  account_ids: z.array(id).nullable(), channel_ids: z.array(id), unanswered_days: z.number().int().nullable(), always: z.boolean(),
  catch_up: z.enum(CATCH_UP_MODES), enabled: z.boolean(),
  /** Null while it is disabled. */
  next_at: epochMs.nullable(), last_run: run.nullable(),
});

const revision = z.strictObject({
  revision: id, created_at: epochMs, origin: z.enum(INSTRUCTION_ORIGINS), bytes: z.number().int(), sha256: z.string(),
  /** The revision whose text a `rollback` took. */
  restored_from: id.nullable(),
});

/** Instructions, titles and prompts are the user's own text and not wrapped. */
export const HUB_RESULT_SCHEMAS = {
  /** The text in force, or that of `--revision`. */
  'instructions show': z.strictObject({
    /** Null for a hand edit that is not recorded yet. */
    revision: id.nullable(), sha256: z.string(), bytes: z.number().int(), content: z.string(),
    /** Why the file is not used. Null if it is, and with `--revision`. */
    problem: z.enum(INSTRUCTION_PROBLEMS).nullable(),
  }),
  /** Newest first. */
  'instructions history': z.strictObject({ revisions: z.array(revision) }),
  /** By id. */
  'schedule list': z.strictObject({ schedules: z.array(schedule) }),
  'schedule show': schedule.extend({
    prompt: z.string().nullable(),
    /** The next 3 times. Empty while it is disabled. `local` is `yyyy-MM-dd HH:mm` in `timezone`. */
    next: z.array(z.strictObject({ at: epochMs, timezone: z.string(), local: z.string() })),
    last_run: run.extend({
      sections,
      deliveries: z.array(z.strictObject({ channel: id, state: z.enum(DELIVERY_STATES), reason: z.enum(DELIVERY_FAILURE_REASONS).nullable(), sent_at: epochMs.nullable() })),
    }).nullable(),
  }),
  /** Only with `--preview`. Otherwise `schedule run` prints the id of the run that waits. */
  'schedule run': z.strictObject({
    /** What a run would end with now. */
    state: z.enum(['done', 'skipped', 'failed']), reason: z.enum(RUN_REASONS).nullable(), sections,
  }),
} as const;
