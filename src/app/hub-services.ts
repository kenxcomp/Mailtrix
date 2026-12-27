import type { CatchUpMode, DeliveryReason, DeliveryState, InstructionOrigin, InstructionProblem, RunReason, RunState, RunTrigger, ScheduleKind, SectionEngine } from '../domain/contracts/hub-names.ts';
import type { FallbackReason } from '../domain/contracts/enums.ts';

export interface InstructionRevision {
  revision: string; createdAt: Date; origin: InstructionOrigin; bytes: number; sha256: string;
  /** The revision whose text a `rollback` took. */
  restoredFrom: string | null;
}
export interface InstructionText {
  /** Null for a hand edit that is not recorded yet. */
  revision: string | null; sha256: string; bytes: number; content: string;
  /** Why the file is not used, so that this is the newest revision. Null if the file is in force. */
  problem: InstructionProblem | null;
}

export interface NewSchedule {
  id: string; kind: ScheduleKind; cron: string;
  /** Named after the kind if missing. */
  title?: string;
  /** Required for `custom`. */
  prompt?: string;
  /** That of the computer if missing. */
  timezone?: string;
  /** Every enabled account if missing. An empty list is `invalid_input`. */
  accountIds?: string[];
  /** `native` if missing. */
  channelIds?: string[];
  /** `latest` if missing. */
  catchUp?: CatchUpMode;
  /** Only for `followups`. */
  unansweredDays?: number;
  always?: boolean;
}
export interface ScheduleRun {
  id: string; trigger: RunTrigger; state: RunState; reason: RunReason | null; slot: Date | null; missed: number; createdAt: Date; finishedAt: Date | null;
}
export interface Schedule {
  id: string; title: string; kind: ScheduleKind; cron: string; timezone: string | null; accountIds: string[] | null; channelIds: string[];
  unansweredDays: number | null; always: boolean; catchUp: CatchUpMode; enabled: boolean; nextAt: Date | null; lastRun: ScheduleRun | null;
}
export interface ReportSection { accountId: string; engine: SectionEngine; fallbackReason: FallbackReason | null; noteworthy: boolean; text: string }
export interface ScheduleDetails extends Schedule {
  prompt: string | null;
  /** The next 3 times. Empty while it is disabled. */
  next: { at: Date; timezone: string; local: string }[];
  lastRun: (ScheduleRun & { sections: ReportSection[]; deliveries: { channel: string; state: DeliveryState; reason: DeliveryReason | null; sentAt: Date | null }[] }) | null;
}
export interface SchedulePreview { state: 'done' | 'skipped' | 'failed'; reason: RunReason | null; sections: ReportSection[] }

/** Standing instructions and schedules. Every method acts as `cli`. There is no tool for an agent that reaches them. */
export interface HubServices {
  instructions: {
    /** The text in force, or a recorded one. `not_found` for an unknown revision. */
    show(revision?: string): InstructionText;
    /**
     * Replaces the text. The same text as the one in force makes no revision and returns the newest. `basedOn` is the
     * `sha256` of the text that was edited: `conflict` if another one is in force by now.
     */
    set(text: string, options?: { origin?: 'cli' | 'edit'; basedOn?: string }): InstructionRevision;
    /** Newest first. */
    history(): InstructionRevision[];
    /** Adds a new revision with the old text. */
    rollback(revision: string): InstructionRevision;
  };
  schedules: {
    /** Starts nothing from the past. `conflict` for an id that exists. */
    add(input: NewSchedule): void;
    /** By id. */
    list(): Schedule[];
    get(id: string): ScheduleDetails;
    setEnabled(id: string, enabled: boolean): void;
    remove(id: string): void;
    /** Queues a run for the daemon or the next `sync --once`, also of a disabled schedule. A run by hand that still waits is returned instead of a second one. */
    run(id: string): { runId: string };
    /** Composes the report here and delivers and stores nothing, except what a question to a model always leaves: its count and its row in the log. */
    preview(id: string): Promise<SchedulePreview>;
  };
}
