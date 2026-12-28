import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { CONFIRMATION_CONTENT_SCHEMAS } from '../domain/contracts/chat-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import { digestOf, validInstructions } from '../instructions/source.ts';
import { rejectRequest } from '../storage/approvals.ts';
import { finishConfirmation, getConfirmation, rejectUndecided, requestsOf, stands, type Confirmation } from '../storage/chat-confirmations.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import type { Writer } from '../storage/writer.ts';
import type { ApprovingContext } from './action-ports.ts';
import { approveConfirmed } from './approve.ts';
import { finishRequests, type Told } from './chat-results.ts';
import { replaceInstructions } from './instruction-service.ts';
import type { ServiceContext } from './service-context.ts';
import type { OperationResult } from './write-services.ts';

/** Carries out what a code has confirmed (plan 4B, section 6.8, steps 5 and 6). The only caller of `approveConfirmed`. */
export interface ConfirmedDeps {
  approving: ApprovingContext; writer: Writer; checkpointNow: ServiceContext['checkpointNow'];
  /** Nothing new begins. */
  stop: AbortSignal;
  /** What runs is cut off, as every operation of the daemon. */
  abort: AbortSignal;
  assertAlive: () => void;
  reach: (name: 'chat.request_done' | 'chat.finished', botId: string) => Promise<void>;
}

/**
 * One request after the other. A failure of one does not stop the others, but a user who may not speak any more does. After a
 * clean stop the confirmation stays `accepted`, and the next start tells what was not done.
 */
export async function carryOutConfirmed(deps: ConfirmedDeps, id: string): Promise<void> {
  const { approving: { db, now }, writer, stop } = deps;
  const c = getConfirmation(db, id);
  if (c?.state !== 'accepted') return;
  if (c.kind === 'instructions') await changeInstructions(deps, c);
  else {
    const told = new Map<string, Told>();
    for (const { request } of requestsOf(db, id, now())) {
      if (stop.aborted) return;
      const answer = await runOne(deps, c, request.id);
      if (answer) told.set(request.id, answer);
      await deps.reach('chat.request_done', c.botId);
    }
    if (stop.aborted) return;
    await writer.runShared(() => { finishRequests(db, c, now(), told); });
  }
  await deps.reach('chat.finished', c.botId);
}

async function runOne({ approving, writer, abort, assertAlive }: ConfirmedDeps, c: Confirmation, requestId: string): Promise<Told | null> {
  const { db, now } = approving;
  try {
    return { notes: notesOf(await approveConfirmed(approving, requestId, c.id, { stop: abort, assertAlive })) };
  } catch (error) {
    assertAlive();
    if (!(error instanceof MailtrixError)) throw error;
    const isRevoked = error.refusal === 'confirmation';
    await writer.runShared(() => {
      if (isRevoked) { rejectUndecided(db, c, 'revoked', now()); return; }
      const found = requestsOf(db, c.id, now()).find(({ request }) => request.id === requestId);
      if (found?.status.state === 'pending') rejectRequest(db, 'chat', found.request, now(), 'changed');
    });
    // The rest was refused for the same reason and says so itself.
    return error.refusal === 'not_pending' ? null : { reason: isRevoked ? CHAT_TEXT.ended.revoked : error.safeMessage };
  }
}

function notesOf({ refusedRecipients, sentCopy }: OperationResult): string[] {
  return [
    // A number and no address: this line stays in the database.
    ...(refusedRecipients.length === 0 ? [] : [`The mail server refused ${refusedRecipients.length} of the recipients. The others get the message.`]),
    ...(sentCopy === 'failed' ? ['The message was sent, but its copy could not be put into Sent.'] : []),
  ];
}

/** `basedOn` is the text that the preview was compared with. A change by hand since then stays. */
async function changeInstructions({ approving, writer, checkpointNow, assertAlive }: ConfirmedDeps, c: Confirmation): Promise<void> {
  const { db, home, now } = approving;
  let failure: MailtrixError | null = null;
  let revision: number | null = null;
  const { value: { text }, replaces } = CONFIRMATION_CONTENT_SCHEMAS.instructions.parse(JSON.parse(c.contentJson));
  try {
    revision = replaceInstructions({ db, home, now, checkpointNow }, validInstructions(text), { origin: 'chat', basedOn: replaces! }, () => {
      assertAlive();
      if (!stands(db, c.id)) throw new MailtrixError('conflict', CHAT_TEXT.ended.revoked);
    }).id;
  } catch (error) {
    assertAlive();
    if (!(error instanceof MailtrixError)) throw error;
    failure = error;
  }
  await writer.runShared(() => {
    finishConfirmation(db, c, failure ? 'failed' : 'done', now(), failure ? { code: failure.code } : { revision, text_sha256: digestOf(text) });
    queueLine(db, c.conversationId, failure ? `${CHAT_TEXT.finished.failed}\n${failure.safeMessage}` : `${CHAT_TEXT.finished.done}\nRevision: ${revision}`, now(), c.id);
  });
}
