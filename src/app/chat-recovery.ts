import type { DatabaseSync } from 'node:sqlite';
import { CHAT_TEXT } from '../domain/contracts/chat-names.ts';
import { CONFIRMATION_CONTENT_SCHEMAS } from '../domain/contracts/chat-schemas.ts';
import { digestOf } from '../instructions/source.ts';
import { endConfirmation, expiredConfirmations, finishConfirmation, rejectUndecided, requestsOf, revokedConfirmations, unfinishedConfirmations, type Confirmation } from '../storage/chat-confirmations.ts';
import { recoverInbox } from '../storage/chat-inbox.ts';
import { queueLine, recoverOutbox } from '../storage/chat-outbox.ts';
import { dueDenied, logDenied } from '../storage/chat-senders.ts';
import { finishRequests, isUnderWay } from './chat-results.ts';
import { instructionsInForce } from './instruction-state.ts';

/** A message that ends the process each time is not tried for ever. */
const STARTS_MAX = 2;
const GIVEN_UP = 'One of your messages could not be dealt with, because Mailtrix was stopped each time. Send it again if you still need it.';

/** What a dead process has left (plan 4B, section 6.8). In a transaction of the caller, before any bot runs. Nothing confirmed is run again. */
export function recoverChats(db: DatabaseSync, home: string, now: number): void {
  for (const c of unfinishedConfirmations(db)) if (c.state === 'accepted') settle(db, home, c, now);
  recoverBot(db, null, now);
}
/** What an earlier worker of one bot has left, or of every bot. Its confirmed work goes on without it. */
export function recoverBot(db: DatabaseSync, botId: string | null, now: number): void {
  for (const c of unfinishedConfirmations(db)) {
    if (c.state !== 'preparing' || (botId !== null && c.botId !== botId)) continue;
    endConfirmation(db, c, 'not_shown', now);
    queueLine(db, c.conversationId, CHAT_TEXT.ended.not_shown, now, c.id);
  }
  for (const conversation of recoverInbox(db, STARTS_MAX, botId)) queueLine(db, conversation, GIVEN_UP, now);
  recoverOutbox(db, botId);
}

/** Whether there is anything to do for `sweepChats`. Without the write lock. */
export const hasSweep = (db: DatabaseSync, now: number, isActive: (id: string) => boolean): boolean =>
  expiredConfirmations(db, now).length > 0 || revokedConfirmations(db).length > 0 || dueDenied(db, now).length > 0 || unfinishedConfirmations(db).some((c) => c.state === 'accepted' && !isActive(c.id));

/**
 * At every tick: codes whose time is over or whose bot has other settings now, and confirmed work whose operation another
 * process had begun. Nobody is told about the first two before they ask. Also the last refused messages, which no later one
 * brings to the log.
 */
export function sweepChats(db: DatabaseSync, home: string, now: number, isActive: (id: string) => boolean): void {
  for (const id of dueDenied(db, now)) logDenied(db, id, now);
  for (const c of revokedConfirmations(db)) endConfirmation(db, c, 'revoked', now);
  for (const c of expiredConfirmations(db, now)) endConfirmation(db, c, 'expired', now);
  for (const c of unfinishedConfirmations(db)) if (c.state === 'accepted' && !isActive(c.id)) settle(db, home, c, now);
}

/** Ends one that nobody works on. For the instructions only the text in force tells whether it was done. */
function settle(db: DatabaseSync, home: string, c: Confirmation, now: number): void {
  if (c.kind === 'instructions') {
    const sha256 = digestOf(CONFIRMATION_CONTENT_SCHEMAS.instructions.parse(JSON.parse(c.contentJson)).value.text);
    const isDone = instructionsInForce(db, home).sha256 === sha256;
    if (isDone) finishConfirmation(db, c, 'done', now, { text_sha256: sha256 }); else endConfirmation(db, c, 'interrupted', now);
    queueLine(db, c.conversationId, isDone ? CHAT_TEXT.finished.done : CHAT_TEXT.ended.interrupted, now, c.id);
    return;
  }
  const requests = requestsOf(db, c.id, now);
  // An operation keeps its claim until that runs out. Until then nobody knows its end.
  if (requests.some(({ status }) => isUnderWay(status.state))) { rejectUndecided(db, c, 'interrupted', now); return; }
  finishRequests(db, c, now, new Map(), true);
}
