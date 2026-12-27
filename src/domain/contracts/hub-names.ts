import { NOTIFICATION_FAILURE_REASONS } from './enums.ts';

/** Frozen vocabulary of standing instructions and schedules (plan 4A, section 8). Implementation and tests import it; neither redefines it. */

/** `external`: a change of the file that was not made by a command. `chat` is stored as `cli` with `instruction_revisions.via_chat`. */
export const INSTRUCTION_ORIGINS = ['default', 'cli', 'edit', 'external', 'rollback', 'chat'] as const;
export type InstructionOrigin = (typeof INSTRUCTION_ORIGINS)[number];
/** Why the file is not used and the newest revision stays in force. `not_regular`: a link, a folder, a pipe. */
export const INSTRUCTION_PROBLEMS = ['missing', 'not_regular', 'unreadable', 'too_large', 'not_utf8'] as const;
export type InstructionProblem = (typeof INSTRUCTION_PROBLEMS)[number];

export const SCHEDULE_KINDS = ['briefing', 'followups', 'digest', 'custom'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];
/** What happens with a time that has passed when Mailtrix comes to it: one late run, or none. */
export const CATCH_UP_MODES = ['latest', 'skip'] as const;
export type CatchUpMode = (typeof CATCH_UP_MODES)[number];

export const RUN_TRIGGERS = ['cron', 'catch_up', 'manual'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];
export const RUN_STATES = ['pending', 'running', 'done', 'skipped', 'failed'] as const;
export type RunState = (typeof RUN_STATES)[number];
/** The state that a run with this reason ends in. A run that is `done` has none. */
export const RUN_REASON_STATES = {
  missed: 'skipped', nothing_new: 'skipped', not_noteworthy: 'skipped',
  /** None of the named ones exists and is enabled. No model is asked. */
  no_channel: 'failed', no_account: 'failed',
  repeated_crash: 'failed',
} as const satisfies Record<string, RunState>;
export type RunReason = keyof typeof RUN_REASON_STATES;
export const RUN_REASONS = Object.keys(RUN_REASON_STATES) as [RunReason, ...RunReason[]];

/** `template`: counts and a list, because no model answered. `none`: nothing to say. */
export const SECTION_ENGINES = ['llm', 'template', 'none'] as const;
export type SectionEngine = (typeof SECTION_ENGINES)[number];

/** As in `notifications`. The reason of a `suppressed` one is always `obsolete`. */
export const DELIVERY_STATES = ['pending', 'sending', 'sent', 'suppressed', 'failed'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];
export const DELIVERY_FAILURE_REASONS = ['obsolete', ...NOTIFICATION_FAILURE_REASONS] as const;
export type DeliveryReason = (typeof DELIVERY_FAILURE_REASONS)[number];
