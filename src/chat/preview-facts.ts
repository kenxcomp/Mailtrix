import type { DatabaseSync } from 'node:sqlite';
import { allWarnings } from '../app/approval-view.ts';
import { instructionsInForce } from '../app/instruction-state.ts';
import { ACTS_BY_ITSELF } from '../app/rulebook-service.ts';
import { required } from '../app/service-context.ts';
import { intactContent } from '../approval/content.ts';
import { finishedBody } from '../compose/body.ts';
import type { ChatBotKind } from '../domain/contracts/chat-names.ts';
import type { MessageContent } from '../domain/contracts/write-schemas.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getAccount } from '../storage/accounts.ts';
import type { StoredRequest } from '../storage/approvals.ts';
import { getDraft } from '../storage/drafts.ts';
import { sectionBasis } from '../storage/section-store.ts';
import { readSource } from '../storage/source-messages.ts';
import { storedCategory } from '../storage/subjects.ts';
import { findRule } from '../app/rulebook-changes.ts';
import { isActing } from '../triage/rule-engine.ts';
import type { LocalContent } from './local-changes.ts';
import { previewParts } from './preview-parts.ts';
import { categoryPreview, instructionsPreview, requestPreview, rulePreview, sectionPreview, type AccountName, type MailFacts, type MessageBody } from './preview.ts';
import { styledBody } from './styled-body.ts';
import type { ChatMessage } from './transport.ts';

/** What is asked for: requests of plan 3 in their order, or one change inside of Mailtrix. */
export type Asked = { accountId: string; requests: readonly StoredRequest[] } | { accountId: string | null; local: LocalContent };
export interface Target { kind: ChatBotKind; codeLine: string }

/**
 * The preview of what is stored, at the proposal and once more when the code comes. `parts` is null if a chat cannot show all
 * of it. Reads in the transaction of the caller, and throws if something of it is gone or was altered.
 */
export function renderPreview(db: DatabaseSync, home: string, asked: Asked, target: Target): { message: ChatMessage; parts: ChatMessage[] | null } {
  const parted = (message: ChatMessage) => ({ message, parts: previewParts(message, target.kind, target.codeLine) });
  if ('requests' in asked) return parted(requestPreview(nameOf(db, asked.accountId), asked.requests.map((request) => mailFacts(db, request))));
  const { accountId, local } = asked;
  if (local.kind !== 'instructions') return parted(localPreview(db, nameOf(db, accountId!), local));
  const { text: before, revision } = instructionsInForce(db, home);
  const facts = { before, after: local.content.value.text, revision: revision?.id ?? null };
  const short = parted(instructionsPreview(facts, false));
  return short.parts ? short : parted(instructionsPreview(facts, true));
}

const nameOf = (db: DatabaseSync, id: string): AccountName => required(getAccount(db, id), 'account');

function mailFacts(db: DatabaseSync, row: StoredRequest): MailFacts {
  const request = intactContent(row);
  if (!request) throw new MailtrixError('conflict', 'the request was altered');
  const source = row.target_message_id === null ? null : readSource(db, row.target_message_id);
  return { request, source, warnings: allWarnings(db, request, source), body: 'text' in request.content ? bodyOf(db, request.content) : null };
}

/** Divides the finished text at the end of the user's own. If the draft does not tell where that is, all of it counts as own, in which nothing is active either. */
function bodyOf(db: DatabaseSync, { text, html = null, draft_id, draft_revision }: MessageContent): MessageBody {
  const spans = html === null ? [] : styledBody(html).spans;
  const draft = getDraft(db, draft_id);
  const own = draft?.revision !== draft_revision || !hasOriginal(draft) ? text
    : draft.text.trim() === '' ? '' : finishedBody({ kind: 'new', text: draft.text, includeQuote: false, bodyFormat: draft.bodyFormat, attachments: [] }, null).text;
  if (!text.startsWith(own)) return { own: { text, spans }, rest: '' };
  return { own: { text: own, spans: spans.flatMap(({ style, start, length }) => (start < own.length ? [{ style, start, length: Math.min(length, own.length - start) }] : [])) }, rest: text.slice(own.length) };
}
/** Whether the message holds text of a mail that was received. */
export const hasOriginal = ({ kind, includeQuote }: { kind: string; includeQuote: boolean }): boolean => kind === 'forward' || (kind !== 'new' && includeQuote);

function localPreview(db: DatabaseSync, account: AccountName, local: Exclude<LocalContent, { kind: 'instructions' }>): ChatMessage {
  switch (local.kind) {
    case 'category': {
      const { message_id: id, category } = local.content.value;
      const { category: found, own } = storedCategory(db, id);
      return categoryPreview(account, required(readSource(db, id), 'message'), own ?? found ?? 'none', category);
    }
    case 'section': {
      const { subscription_id: id, section } = local.content.value;
      return sectionPreview(account, subscriptionOf(db, id, account.id), sectionBasis(db, id).assigned ?? 'none', section);
    }
    case 'rule_add': return rulePreview(account, local.kind, { id: null, ...local.content.value }, isActing(local.content.value.action) ? ACTS_BY_ITSELF : null);
    default: {
      const { rule_id: id, name, match, action } = local.content.value;
      const acts = isActing(action) && (local.kind === 'rule_enable' || findRule(db, id).enabled);
      return rulePreview(account, local.kind, { id, name, match, action }, !acts ? null : local.kind === 'rule_enable' ? ACTS_BY_ITSELF : `Without this change: ${ACTS_BY_ITSELF}`);
    }
  }
}

export function subscriptionOf(db: DatabaseSync, id: number, accountId: string): { name: string; sender: string | null } {
  const row = required(db.prepare('SELECT list_key, display_name, sender_address FROM subscriptions WHERE id = ? AND account_id = ?').get(id, accountId) ?? null, 'subscription');
  return { name: String(row['display_name'] ?? row['list_key']), sender: row['sender_address'] as string | null };
}
