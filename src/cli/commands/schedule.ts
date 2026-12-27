import type { NewSchedule } from '../../app/hub-services.ts';
import { toPreviewResult, toScheduleResult, toScheduleRow } from '../../app/read/hub-rows.ts';
import type { CatchUpMode, ScheduleKind } from '../../domain/contracts/hub-names.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { given, usage } from '../args.ts';
import type { Command } from '../context.ts';
import { previewText, schedulesText, scheduleText } from '../format-hub.ts';
import { readStdin } from '../secret-input.ts';
import { change } from './account.ts';

const text = { type: 'string' } as const;
const many = { type: 'string', multiple: true } as const;
const flag = { type: 'boolean' } as const;
/** Of a character in UTF-8. */
const CHAR_MAX_BYTES = 4;

export const scheduleCommands: Record<string, Command> = {
  'schedule add': {
    options: {
      id: text, kind: text, cron: text, title: text, prompt: text, 'prompt-stdin': flag, timezone: text, account: many, channel: many, 'catch-up': text, 'unanswered-days': text, always: flag,
    },
    async run(context, args) {
      if (args.has('prompt') && args.flag('prompt-stdin')) throw usage('use either --prompt or --prompt-stdin');
      const schedule: NewSchedule = {
        id: args.required('id'), kind: args.required('kind') as ScheduleKind, cron: args.required('cron'),
        ...given<Partial<NewSchedule>>({
          title: args.text('title'), prompt: args.flag('prompt-stdin') ? await readStdin('the prompt', LIMITS.schedulePromptMaxChars * CHAR_MAX_BYTES + 2) : args.text('prompt'),
          timezone: args.text('timezone'), accountIds: args.list('account'), channelIds: args.list('channel'), catchUp: args.text('catch-up') as CatchUpMode | undefined,
          unansweredDays: args.number('unanswered-days'), always: args.flag('always') || undefined,
        }),
      };
      const { next } = await context.withServices((services) => { services.schedules.add(schedule); return services.schedules.get(schedule.id); });
      const [first] = next;
      context.done(`Added schedule ${schedule.id}.${first === undefined ? '' : ` Its first time is ${first.local} ${first.timezone}.`} Try it with: mailtrix schedule run ${schedule.id} --preview`, schedule.id);
    },
  },
  'schedule list': {
    async run(context) {
      const result = { schedules: (await context.withServices((services) => services.schedules.list())).map(toScheduleRow) };
      context.print(result, schedulesText(result));
    },
  },
  'schedule show': {
    positionals: ['<id>'],
    async run(context, args) {
      const result = toScheduleResult(await context.withServices((services) => services.schedules.get(args.positional(0))));
      context.print(result, scheduleText(result));
    },
  },
  'schedule enable': change((services, args) => services.schedules.setEnabled(args.positional(0), true), ['<id>'], 'Schedule enabled. Times that have passed are not made up for.'),
  'schedule disable': change((services, args) => services.schedules.setEnabled(args.positional(0), false), ['<id>'], 'Schedule disabled.'),
  'schedule run': {
    positionals: ['<id>'], options: { preview: flag },
    async run(context, args) {
      const id = args.positional(0);
      if (args.flag('preview')) {
        const result = toPreviewResult(await context.withServices((services) => services.schedules.preview(id)));
        context.print(result, previewText(result));
        return;
      }
      const { runId } = await context.withServices((services) => services.schedules.run(id));
      context.done(`The daemon, or the next mailtrix sync --once, makes the report. Read it with: mailtrix schedule show ${id}`, runId);
    },
  },
  'schedule remove': change((services, args) => services.schedules.remove(args.positional(0)), ['<id>'], 'Schedule removed, with its reports.'),
};
