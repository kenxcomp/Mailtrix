import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../domain/ports.ts';
import type { Writer } from '../storage/writer.ts';
import { hasHandEdit, recordHandEdit } from './instruction-state.ts';

/** Puts a change that the user made with an editor into the history. Questions do not wait for this: they read the file themselves. */
export function createInstructionWatch({ db, home, writer, now, logger }: { db: DatabaseSync; home: string; writer: Writer; now: () => Date; logger: Logger }): () => Promise<void> {
  return async () => {
    if (!hasHandEdit(db, home)) return;
    // Read once more there, because a command can be between its rename and its commit.
    await writer.runShared(() => { recordHandEdit(db, home, 'daemon', now().getTime()); });
    logger.log('info', 'instructions.recorded');
  };
}
