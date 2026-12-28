import type { Redactor } from '../credentials/redactor.ts';
import type { LogFields, Logger } from '../domain/ports.ts';

const STRING_FIELDS = ['accountId', 'profileId', 'channelId', 'botId', 'code', 'state'] as const;
const NUMBER_FIELDS = ['mailboxId', 'messageId', 'count', 'durationMs'] as const;
const MAX_FIELD_CHARS = 100;

/** One JSON object per line. Unknown fields are dropped. Each value is redacted on its own, so the line stays valid JSON. */
export function createLogger(write: (line: string) => void, redactor: Redactor): Logger {
  const clean = (value: string) => redactor.redact(value).slice(0, MAX_FIELD_CHARS);
  return {
    log(level, event, fields: LogFields = {}) {
      const line: Record<string, string | number> = { at: new Date().toISOString(), level, event: clean(String(event)) };
      for (const key of STRING_FIELDS) if (typeof fields[key] === 'string') line[key] = clean(fields[key]);
      for (const key of NUMBER_FIELDS) {
        const value = fields[key];
        if (typeof value === 'number') line[key] = clean(String(value)) === String(value) ? value : clean(String(value));
      }
      write(JSON.stringify(line));
    },
  };
}

export const silentLogger: Logger = { log() {} };
