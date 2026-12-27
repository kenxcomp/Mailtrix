import { MailtrixError } from '../domain/errors.ts';
import { discardTemporary, putInPlace, writeTemporary } from '../instructions/file.ts';
import { digestOf, validInstructions } from '../instructions/source.ts';
import { addRevision, getRevision, listRevisions, type StoredRevision } from '../storage/instructions.ts';
import { immediateBlocking } from '../storage/transaction.ts';
import type { HubServices, InstructionRevision } from './hub-services.ts';
import { instructionsInForce, recordHandEdit } from './instruction-state.ts';
import { required, rowId, type ServiceContext } from './service-context.ts';

type InstructionChange = { origin: 'cli' | 'edit' | 'chat'; basedOn?: string } | { origin: 'rollback'; restoredFrom: number };

/**
 * Row, rename and commit in this order, in one transaction of its own. After a crash between the last two, the file is one that
 * the history does not know, and the next look records it as a hand edit. The caller has checked the text.
 */
export function replaceInstructions({ db, home, now, checkpointNow }: Pick<ServiceContext, 'db' | 'home' | 'now' | 'checkpointNow'>, text: string, change: InstructionChange, assertAlive: () => void = () => {}): StoredRevision {
  const actor = change.origin === 'chat' ? 'chat' : 'cli';
  const temporary = writeTemporary(home, text);
  checkpointNow('instructions.written');
  try {
    return immediateBlocking(db, () => {
      assertAlive();
      const at = now();
      const current = instructionsInForce(db, home);
      if (change.origin !== 'rollback' && change.basedOn !== undefined && change.basedOn !== current.sha256) throw new MailtrixError('conflict', 'the instructions were changed meanwhile');
      const { revision, problem } = recordHandEdit(db, home, actor, at);
      const isSame = change.origin !== 'rollback' && revision !== null && digestOf(text) === revision.sha256;
      if (isSame && problem === null) return revision;
      const added = isSame ? revision : addRevision(db, { text, origin: change.origin, actor, now: at, ...(change.origin === 'rollback' ? { restoredFrom: change.restoredFrom } : {}) });
      putInPlace(home, temporary);
      checkpointNow('instructions.replaced');
      return added;
    });
  } finally {
    discardTemporary(temporary);
  }
}

export function instructionService({ db, home, now, checkpointNow }: ServiceContext): HubServices['instructions'] {
  const revisionOf = (id: string): StoredRevision => required(getRevision(db, rowId(id, 'revision')), 'revision');

  const replace = (text: string, change: InstructionChange) => toRevision(replaceInstructions({ db, home, now, checkpointNow }, text, change));

  return {
    show(id) {
      if (id !== undefined) {
        const { content, bytes, sha256 } = revisionOf(id);
        return { revision: id, sha256, bytes, content, problem: null };
      }
      const { text, sha256, problem, revision } = instructionsInForce(db, home);
      return { revision: revision === null ? null : String(revision.id), sha256, bytes: Buffer.byteLength(text), content: text, problem };
    },
    set: (text, { origin = 'cli', basedOn } = {}) => replace(validInstructions(text), { origin, ...(basedOn === undefined ? {} : { basedOn }) }),
    history: () => listRevisions(db).map(toRevision),
    rollback(id) {
      const { id: restoredFrom, content } = revisionOf(id);
      return replace(content, { origin: 'rollback', restoredFrom });
    },
  };
}

const toRevision = ({ id, createdAt, origin, bytes, sha256, restoredFrom }: StoredRevision): InstructionRevision => ({
  revision: String(id), createdAt: new Date(createdAt), origin, bytes, sha256, restoredFrom: restoredFrom === null ? null : String(restoredFrom),
});
