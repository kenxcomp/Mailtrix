import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../domain/contracts/limits.ts';
import { MailtrixError } from '../domain/errors.ts';
import { nextSlot, readCron } from '../schedule/cron.ts';
import { localText } from '../schedule/local.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { getChannel } from '../storage/channel-store.ts';
import { readDeliveries } from '../storage/report-deliveries.ts';
import { lastRun, queueRun, type StoredRun } from '../storage/schedule-runs.ts';
import { readSections } from '../storage/schedule-sections.ts';
import { deleteSchedule, getSchedule, insertSchedule, listSchedules, setScheduleEnabled, type StoredSchedule } from '../storage/schedules.ts';
import { immediateBlocking, readTransaction } from '../storage/transaction.ts';
import type { HubServices, Schedule, ScheduleDetails, ScheduleRun } from './hub-services.ts';
import { previewSchedule, toReportSection } from './schedule-preview.ts';
import { validSchedule } from './schedule-validation.ts';
import { required, type ServiceContext } from './service-context.ts';

const SHOWN_TIMES = 3;

export function scheduleService(context: ServiceContext): HubServices['schedules'] {
  const { db, now, zone } = context;
  const schedule = (id: string): StoredSchedule => required(getSchedule(db, id), 'schedule');
  const change = (action: string, id: string, fn: () => void): void => immediateBlocking(db, () => {
    fn();
    writeAudit(db, { at: now(), actor: 'cli', event: 'schedule.changed', detail: { action, schedule: id } });
  });

  return {
    add(input) {
      const valid = validSchedule(input, zone(), now());
      change('add', valid.id, () => {
        if (getSchedule(db, valid.id)) throw new MailtrixError('conflict', 'a schedule with this id already exists');
        for (const id of valid.accountIds ?? []) required(getAccount(db, id), 'account');
        for (const id of valid.channelIds) required(getChannel(db, id), 'channel');
        if (listSchedules(db).length >= LIMITS.schedulesMax) throw new MailtrixError('invalid_input', `there can be at most ${LIMITS.schedulesMax} schedules`);
        insertSchedule(db, valid, now());
      });
    },
    list: () => readTransaction(db, () => listSchedules(db).map((one) => toSchedule(db, one, zone(), now()))),
    get: (id) => readTransaction(db, () => toDetails(db, schedule(id), zone(), now())),
    setEnabled(id, enabled) {
      change(enabled ? 'enable' : 'disable', id, () => {
        const { accountIds, channelIds } = schedule(id);
        // Its last account or channel was removed. An empty list never means all.
        if (enabled && (channelIds.length === 0 || accountIds?.length === 0)) {
          throw new MailtrixError('conflict', `the schedule has no ${channelIds.length === 0 ? 'channel' : 'account'} any more; remove it and add it again`);
        }
        setScheduleEnabled(db, id, enabled, now());
      });
    },
    remove(id) { change('remove', id, () => { schedule(id); deleteSchedule(db, id); }); },
    run: (id) => immediateBlocking(db, () => ({ runId: String(queueRun(db, schedule(id), now())) })),
    preview: async (id) => previewSchedule(context, schedule(id)),
  };
}

/** The next times after now, oldest first. */
function nextTimes({ cron, timezone, enabled }: StoredSchedule, here: string, now: number, count: number): number[] {
  const times: number[] = [];
  const parsed = readCron(cron);
  for (let after: number | null = enabled ? now : null; after !== null && times.length < count;) {
    after = nextSlot(parsed, timezone ?? here, after);
    if (after !== null) times.push(after);
  }
  return times;
}

const date = (at: number | null): Date | null => (at === null ? null : new Date(at));
const toRun = ({ id, trigger, state, reason, slot, missed, createdAt, finishedAt }: StoredRun): ScheduleRun =>
  ({ id: String(id), trigger, state, reason, slot: date(slot), missed, createdAt: new Date(createdAt), finishedAt: date(finishedAt) });

function toSchedule(db: DatabaseSync, stored: StoredSchedule, here: string, now: number): Schedule {
  const { id, title, kind, cron, timezone, accountIds, channelIds, options, catchUp, enabled } = stored;
  const run = lastRun(db, id);
  return {
    id, title, kind, cron, timezone, accountIds, channelIds, catchUp, enabled, always: options.always ?? false,
    unansweredDays: kind === 'followups' ? options.unanswered_days ?? LIMITS.unansweredDaysDefault : null,
    nextAt: date(nextTimes(stored, here, now, 1)[0] ?? null), lastRun: run && toRun(run),
  };
}

function toDetails(db: DatabaseSync, stored: StoredSchedule, here: string, now: number): ScheduleDetails {
  const run = lastRun(db, stored.id);
  const timezone = stored.timezone ?? here;
  return {
    ...toSchedule(db, stored, here, now), prompt: stored.prompt,
    next: nextTimes(stored, here, now, SHOWN_TIMES).map((at) => ({ at: new Date(at), timezone, local: localText(at, timezone) })),
    lastRun: run && {
      ...toRun(run), sections: readSections(db, run.id).map((section) => toReportSection(db, run.definition.kind, run.definition.timezone ?? here, section)),
      deliveries: readDeliveries(db, run.id).map(({ sentAt, ...delivery }) => ({ ...delivery, sentAt: date(sentAt) })),
    },
  };
}
