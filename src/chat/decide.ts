import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { intactContent } from '../approval/content.ts';
import { mayUseFiles } from '../approval/files.ts';
import { canonicalBatch, canonicalLocal } from '../domain/contracts/canonical.ts';
import { CHAT_REQUEST_ACTIONS, CHAT_TEXT, type ConfirmationEndReason, type ConfirmationKind } from '../domain/contracts/chat-names.ts';
import { CONFIRMATION_CONTENT_SCHEMAS } from '../domain/contracts/chat-schemas.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import type { AttachedFile } from '../domain/contracts/write-schemas.ts';
import { NEEDED_POLICY, policyCovers } from '../domain/contracts/writes.ts';
import { MailtrixError } from '../domain/errors.ts';
import { acceptConfirmation, endConfirmation, finishConfirmation, getConfirmation, newestConfirmation, openConfirmation, refuseCode, requestsOf, stands, type Confirmation } from '../storage/chat-confirmations.ts';
import { getConversation, type Conversation } from '../storage/chat-conversations.ts';
import { finishMessage } from '../storage/chat-inbox.ts';
import { queueLine } from '../storage/chat-outbox.ts';
import { getDraft } from '../storage/drafts.ts';
import { readWriteSettings } from '../storage/write-settings.ts';
import { applyLocal, replacedNow, type LocalContent } from './local-changes.ts';
import { renderPreview, type Asked } from './preview-facts.ts';
import type { ChatMessage } from './transport.ts';
import type { RunningBot } from './context.ts';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
/** What is stored of a preview, so that the one of the decision can be compared. */
export const previewHash = (message: ChatMessage): string => sha256(JSON.stringify(message));
export const codeOf = (hash: string): string => hash.slice(0, LIMITS.approvalCodeChars);

/** The hash of which the user types the beginning. */
export function contentHash(kind: ConfirmationKind, id: string, accountId: string | null, content: unknown): string {
  if (kind === 'request' || kind === 'batch') {
    const { requests } = content as { requests: { id: string; payload_sha256: string }[] };
    return kind === 'request' ? requests[0]!.payload_sha256 : sha256(canonicalBatch(requests));
  }
  return sha256(canonicalLocal(kind, id, accountId, content as { value: unknown; replaces: string | null }));
}

/** The change is confirmed but could not be made. Everything of the transaction goes back, and the confirmation ends as `changed`. */
class NotApplied extends Error {}

export interface Deciding { db: DatabaseSync; home: string; bot: RunningBot; conversation: Conversation; inboxId: number; code: string; now: number }

/** `accepted`: the work of this confirmation has to be carried out. Null: everything is over already. */
export type Decision = { accepted: string } | null;

/**
 * The deciding transaction (plan 4B, section 6.8, step 4): every check, the answer to the user, and the end of the message with
 * the code. `areFilesIntact` was asked right before it, because reading files takes time. Call it with `write`, which runs its
 * argument in one transaction: a second one is needed where a local change cannot be made. `about` is asked in each of them,
 * and gives null if the message with the code does not count and is dealt with.
 */
export async function decideWith(write: <T>(fn: () => T) => Promise<T>, about: () => Deciding | null, filesOf: string | null): Promise<Decision> {
  try {
    return await write(() => { const deciding = about(); return deciding && decide(deciding, filesOf); });
  } catch (error) {
    if (!(error instanceof NotApplied)) throw error;
    return write(() => {
      const deciding = about();
      if (!deciding) return null;
      const { db, conversation, inboxId, now } = deciding;
      const open = openConfirmation(db, conversation.id);
      finishMessage(db, inboxId);
      if (open) endWith(db, open, 'changed', now);
      return null;
    });
  }
}

function endWith(db: DatabaseSync, confirmation: Confirmation, reason: ConfirmationEndReason, now: number): null {
  endConfirmation(db, confirmation, reason, now);
  queueLine(db, confirmation.conversationId, CHAT_TEXT.ended[reason], now, confirmation.id);
  return null;
}

function decide({ db, home, bot, conversation, inboxId, code, now }: Deciding, filesOf: string | null): Decision {
  finishMessage(db, inboxId);
  const open = openConfirmation(db, conversation.id);
  const about = { botId: bot.id, conversationId: conversation.id, confirmation: open };
  if (!open) {
    refuseCode(db, about, 'nothing_waiting', now);
    const last = newestConfirmation(db, conversation.id);
    queueLine(db, conversation.id, last?.state === 'ended' ? `${CHAT_TEXT.nothingWaiting}\n${CHAT_TEXT.ended[last.reason as ConfirmationEndReason]}` : CHAT_TEXT.nothingWaiting, now);
    return null;
  }
  if (!stands(db, open.id)) return endWith(db, open, 'revoked', now);
  if (open.state === 'preparing') {
    refuseCode(db, about, 'not_shown_yet', now);
    queueLine(db, conversation.id, CHAT_TEXT.notShownYet, now, open.id);
    return null;
  }
  // A time that lies before the preview means that the clock was set back.
  if (open.expiresAt! <= now || open.shownAt! > now) return endWith(db, open, 'expired', now);
  if (code !== codeOf(open.sha256)) {
    const left = refuseCode(db, about, 'wrong_code', now);
    if (left <= 0) return endWith(db, open, 'attempts', now);
    queueLine(db, conversation.id, CHAT_TEXT.wrongCode(left), now, open.id);
    return null;
  }
  const asked = unchanged(db, home, bot, open, now, filesOf === open.id);
  if (!asked) return endWith(db, open, 'changed', now);
  acceptConfirmation(db, open, inboxId, now);
  if (!('local' in asked) || asked.local.kind === 'instructions') return { accepted: open.id };
  let detail;
  try {
    detail = applyLocal(db, open.accountId!, asked.local, open.id, now);
  } catch (error) {
    if (error instanceof MailtrixError) throw new NotApplied();
    throw error;
  }
  const accepted = getConfirmation(db, open.id)!;
  finishConfirmation(db, accepted, 'done', now, detail);
  queueLine(db, conversation.id, 'rule' in detail ? `${CHAT_TEXT.finished.done}\nRule: ${detail['rule']}` : CHAT_TEXT.finished.done, now, open.id);
  return null;
}

/** What was shown, if all of it is still exactly so and still allowed. */
function unchanged(db: DatabaseSync, home: string, bot: RunningBot, c: Confirmation, now: number, areFilesIntact: boolean): Asked | null {
  try {
    const content = CONFIRMATION_CONTENT_SCHEMAS[c.kind].parse(JSON.parse(c.contentJson));
    if (contentHash(c.kind, c.id, c.accountId, content) !== c.sha256) return null;
    if (c.draftId !== null) {
      const draft = getDraft(db, c.draftId);
      if (draft?.state !== 'ready' || draft.revision !== c.draftRevision || getConversation(db, c.conversationId)?.draftId !== draft.id) return null;
    }
    const asked = 'requests' in content ? requestsStand(db, c, content.requests, now, areFilesIntact) : localStands(db, home, c, content);
    if (!asked) return null;
    const { message } = renderPreview(db, home, asked, { kind: bot.kind, codeLine: CHAT_TEXT.codeLine(codeOf(c.sha256), c.chatType) });
    return previewHash(message) === c.previewSha256 ? asked : null;
  } catch (error) {
    // Something of it is gone. Any other failure is none of an answer of the user.
    if (error instanceof MailtrixError && error.code !== 'protocol_error') return null;
    throw error;
  }
}

function requestsStand(db: DatabaseSync, c: Confirmation, listed: readonly { id: string; payload_sha256: string }[], now: number, areFilesIntact: boolean): Asked | null {
  const found = requestsOf(db, c.id, now);
  const { policy } = readWriteSettings(db, c.accountId!);
  const actions: readonly string[] = CHAT_REQUEST_ACTIONS;
  const stand = found.length === listed.length && found.every(({ request, status }, index) => {
    const content = intactContent(request);
    const files = content === null ? [] : filesIn(content);
    return content !== null && request.id === listed[index]!.id && request.payload_sha256 === listed[index]!.payload_sha256 && request.actor === 'chat' && request.account_id === c.accountId
      && status.state === 'pending' && actions.includes(request.action) && policyCovers(policy, NEEDED_POLICY[request.action])
      && (files.length === 0 || (areFilesIntact && mayUseFiles(db, request.account_id, files)));
  });
  return stand ? { accountId: c.accountId!, requests: found.map(({ request }) => request) } : null;
}
export const filesIn = ({ content }: NonNullable<ReturnType<typeof intactContent>>): readonly AttachedFile[] => ('text' in content ? content.attachments ?? [] : []);

function localStands(db: DatabaseSync, home: string, c: Confirmation, content: unknown): Asked | null {
  const local = { kind: c.kind, content } as LocalContent;
  const replaced = replacedNow(db, home, { kind: local.kind, value: local.content.value } as Parameters<typeof replacedNow>[2]);
  return replaced === local.content.replaces ? { accountId: c.accountId, local } : null;
}
