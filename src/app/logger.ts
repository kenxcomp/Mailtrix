import type { Redactor } from '../credentials/redactor.ts';
import type { LogFields, Logger } from '../domain/ports.ts';

const STRING_FIELDS = ['accountId', 'profileId', 'channelId', 'code', 'state'] as const;
const NUMBER_FIELDS = ['mailboxId', 'messageId', 'count', 'durationMs'] as const;
const MAX_FIELD_CHARS = 100;

/** One JSON object per line. Unknown fields are dropped. */
export function createLogger(write: (line: string) => void, redactor: Redactor): Logger {
  return {
    log(level, event, fields: LogFields = {}) {
      const line: Record<string, string | number> = { at: new Date().toISOString(), level, event: String(event).slice(0, MAX_FIELD_CHARS) };
      for (const key of STRING_FIELDS) if (typeof fields[key] === 'string') line[key] = fields[key].slice(0, MAX_FIELD_CHARS);
      for (const key of NUMBER_FIELDS) if (typeof fields[key] === 'number') line[key] = fields[key];
      write(redactor.redact(JSON.stringify(line)));
    },
  };
}

export const silentLogger: Logger = { log() {} };
