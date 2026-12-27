import type { DatabaseSync } from 'node:sqlite';
import type { SourceMessage } from '../compose/source.ts';
import { LIMITS } from '../domain/contracts/limits.ts';
import { WRITE_TOOL_SCHEMAS, type WriteToolInput, type WriteToolName, type WriteToolResult } from '../domain/contracts/write-schemas.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import type { Clock } from '../domain/ports.ts';
import { givenItem } from '../kenotex/item.ts';
import { getAccount } from '../storage/accounts.ts';
import { listRequests } from '../storage/approvals.ts';
import { getDraft, insertDraft, listDrafts } from '../storage/drafts.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, readTransaction } from '../storage/transaction.ts';
import { toApproval } from './approval-view.ts';
import { aboutNew, prepareDraft, refusable, viewDraft } from './drafts.ts';
import { requestItem } from './kenotex-requests.ts';
import { decodeUuidCursor, page } from './read/cursor.ts';
import { validInput } from './read/input.ts';
import { toApprovalRow, toDraftResult, toDraftRow, toReceiptResult } from './read/write-rows.ts';
import { requestAction, requestSending, toReceipt, type Filed, type MailWish, type Requester } from './requests.ts';
import { rowId } from './service-context.ts';
import type { NewDraft } from './write-services.ts';

/** Input is validated against WRITE_TOOL_SCHEMAS (`invalid_input`). */
export type RequestTools = { [T in WriteToolName]: (input: WriteToolInput<T>) => WriteToolResult<T> };

/**
 * What an agent can ask for (plan 3, section 6.10): it makes drafts and requests, and can carry nothing out. `db` is the
 * connection of `openRequestWriter`. `accounts` limits every tool to those ids. Must not import code that knows a
 * credential, a provider, the network, the bytes of a message or the executor.
 */
export function createRequestTools(db: DatabaseSync, options: { accounts?: string[]; clock: Clock }): RequestTools {
  const allowed = options.accounts ? new Set(options.accounts) : null;
  const now = () => options.clock.now().getTime();
  /** What belongs to an account that this server does not serve does not exist for its client. */
  const seen = <T extends { accountId: string }>(found: T | null, what: string): T => {
    if (!found || (allowed && !allowed.has(found.accountId))) throw new MailtrixError('not_found', `no such ${what}`);
    return found;
  };
  const account = (id: string) => seen(getAccount(db, id) && { accountId: id }, 'account').accountId;
  const listed = ({ account_id, limit = LIMITS.listLimitDefault, cursor }: WriteToolInput<'list_drafts'>) => ({
    ...(account_id !== undefined ? { accounts: [account(account_id)] } : allowed ? { accounts: [...allowed] } : {}),
    ...(cursor === undefined ? {} : { before: decodeUuidCursor(cursor) }), limit: limit + 1,
  });
  /** One more row than asked for was read. */
  const paged = <T extends { id: string; createdAt: Date }>(found: T[], { limit }: { limit: number }) => page(found, limit - 1, ({ createdAt, id }) => ({ at: createdAt.getTime(), id }));

  /** A refusal is thrown only after the transaction, so its row in the log stays. */
  const request = (make: (requester: Requester) => Filed) => toReceiptResult(toReceipt(immediateBlocking(db, () => make({ db, now: now(), actor: 'mcp' }))));
  const about = (messageId: string, make: (requester: Requester, source: SourceMessage) => Filed) =>
    request((requester) => make(requester, seen(readSource(db, rowId(messageId, 'message')), 'message')));
  const act = (messageId: string, wish: MailWish) => about(messageId, (requester, source) => requestAction(requester, source, wish));
  const show = (id: string) => readTransaction(db, () => toDraftResult(viewDraft(db, seen(getDraft(db, id), 'draft'))));

  const tools: RequestTools = {
    create_draft({ account_id, message_id, include_quote, save_to, body_format, attach_original, ...rest }) {
      if (body_format === 'markdown' || attach_original !== undefined) notImplemented('create_draft with Markdown or attachments');
      const input = given({ ...rest, accountId: account_id, messageId: message_id, includeQuote: include_quote, saveTo: save_to }) as NewDraft;
      account(account_id);
      const made = immediateBlocking(db, () => refusable(db, aboutNew('mcp', input, now()), () => {
        const draft = prepareDraft(db, 'mcp', input);
        insertDraft(db, draft, now());
        return draft.id;
      }));
      if ('refused' in made) throw made.refused;
      return show(made.value);
    },
    get_draft: ({ draft_id }) => show(draft_id),
    list_drafts: (input) => readTransaction(db, () => {
      const wanted = listed(input);
      const { rows, next } = paged(listDrafts(db, wanted).map((draft) => viewDraft(db, draft)), wanted);
      return { drafts: rows.map(toDraftRow), next_cursor: next };
    }),
    send_draft: ({ draft_id }) => request((requester) => requestSending(requester, seen(getDraft(db, draft_id), 'draft'))),
    delete_email: ({ message_id, permanent = false }) => act(message_id, { action: 'delete', permanent }),
    apply_label: ({ message_id, label }) => act(message_id, { action: 'label', label }),
    archive_email: ({ message_id }) => act(message_id, { action: 'archive' }),
    quarantine_email: ({ message_id }) => act(message_id, { action: 'quarantine' }),
    propose_kenotex_item: ({ message_id, ...values }) => about(message_id, (requester, source) => requestItem(requester, source, givenItem(given(values), source.subject, requester.now))),
    list_approvals: ({ all = false, ...input }) => readTransaction(db, () => {
      const wanted = listed(input);
      const { rows, next } = paged(listRequests(db, { ...wanted, all }, now()).map(toApproval), wanted);
      return { approvals: rows.map(toApprovalRow), next_cursor: next };
    }),
  };
  const checked = <T extends WriteToolName>(name: T) => (input: WriteToolInput<T>): WriteToolResult<T> => tools[name](validInput(WRITE_TOOL_SCHEMAS[name].input, input) as WriteToolInput<T>);
  return Object.fromEntries(Object.keys(tools).map((name) => [name, checked(name as WriteToolName)])) as unknown as RequestTools;
}

/** Without the fields that were left out. */
function given<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
