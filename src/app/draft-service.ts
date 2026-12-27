import { LIMITS } from '../domain/contracts/limits.ts';
import { getAccount } from '../storage/accounts.ts';
import { discardDraft, getDraft, insertDraft, listDrafts, replaceText } from '../storage/drafts.ts';
import { endSavesOf } from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, immediateWithRetry, readTransaction } from '../storage/transaction.ts';
import { Writer } from '../storage/writer.ts';
import { finishedBody } from '../compose/body.ts';
import { MailtrixError, notImplemented } from '../domain/errors.ts';
import { attachmentService } from './attachment-service.ts';
import { queueSave, writeOut } from './draft-worker.ts';
import { aboutNew, prepareDraft, refusable, viewDraft, written } from './drafts.ts';
import { commandRunner } from './model-runner.ts';
import { assertReady, requestSending, toReceipt } from './requests.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function draftService(context: ServiceContext): WriteServices['drafts'] {
  const { db, now } = context;
  const stored = (id: string) => required(getDraft(db, id), 'draft');
  const view = (id: string) => readTransaction(db, () => viewDraft(db, stored(id)));
  /** A refusal is thrown after its row in the log was stored. */
  const accepted = <T>(answer: { value: T } | { refused: MailtrixError }): T => { if ('refused' in answer) throw answer.refused; return answer.value; };

  return {
    ...attachmentService(context),
    async create(input, files = []) {
      if (files.length > 0 || input.attachOriginal !== undefined || input.bodyFormat === 'markdown') notImplemented('draft create with attachments or Markdown');
      const about = aboutNew('cli', input, now());
      const { draft, owner, source } = accepted(await immediateWithRetry(db, () => {
        const account = required(getAccount(db, input.accountId), 'account');
        return refusable(db, about, () => {
          const draft = prepareDraft(db, 'cli', input);
          return { draft, owner: { id: account.id, generation: account.generation }, source: draft.messageId === null ? null : readSource(db, draft.messageId) };
        });
      }));
      // The row comes with its text, so a command that is cut off leaves nothing half done.
      const text = draft.intent === null ? null
        : await writeOut(commandRunner(context), owner, draft.messageId, { kind: draft.kind, author: 'cli', intent: draft.intent, source }, new AbortController().signal);
      accepted(await new Writer(db, () => {}).run(owner, () => refusable(db, about, () => {
        insertDraft(db, { ...draft, state: 'ready', ...text }, now());
        if (draft.saveTo === 'provider') queueSave(db, 'cli', stored(draft.id), now());
      })));
      return view(draft.id);
    },
    list: (accountId) => readTransaction(db, () => {
      if (accountId !== undefined) required(getAccount(db, accountId), 'account');
      return listDrafts(db, accountId === undefined ? {} : { accounts: [accountId] }).map((draft) => viewDraft(db, draft));
    }),
    get: view,
    update(id, body) {
      const text = written(body, LIMITS.draftTextMaxBytes, 'the text');
      immediateBlocking(db, () => {
        const draft = stored(id);
        assertReady(draft);
        finishedBody(draft.kind, text, draft.includeQuote, draft.messageId === null ? null : readSource(db, draft.messageId));
        replaceText(db, draft, text, now());
      });
      return view(id);
    },
    save(id) {
      accepted(immediateBlocking(db, () => {
        const draft = stored(id);
        assertReady(draft);
        return refusable(db, { actor: 'cli', now: now(), accountId: draft.accountId, messageId: draft.messageId, draft: id }, () => queueSave(db, 'cli', draft, now()));
      }));
    },
    discard(id) {
      immediateBlocking(db, () => {
        const draft = stored(id);
        if (draft.state === 'discarded') throw new MailtrixError('conflict', 'the draft was discarded already');
        discardDraft(db, draft, now());
        endSavesOf(db, draft.accountId, id, now());
      });
    },
    send: (id) => toReceipt(immediateBlocking(db, () => requestSending({ db, now: now(), actor: 'cli' }, stored(id)))),
  };
}
