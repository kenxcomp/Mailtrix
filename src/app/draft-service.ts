import { LIMITS } from '../domain/contracts/limits.ts';
import { getAccount } from '../storage/accounts.ts';
import { discardDraft, editDraft, getDraft, insertDraft, listDrafts } from '../storage/drafts.ts';
import { endSavesOf } from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, immediateWithRetry, readTransaction } from '../storage/transaction.ts';
import { Writer } from '../storage/writer.ts';
import { finishedBody } from '../compose/body.ts';
import { MailtrixError } from '../domain/errors.ts';
import { localFiles, orDiscard, stageLocalFiles, storeAttachments } from './attachment-files.ts';
import { attachmentService } from './attachment-service.ts';
import { queueSave, writeOut } from './draft-worker.ts';
import { aboutNew, prepareDraft, refusable, viewDraft, written } from './drafts.ts';
import { commandRunner } from './model-runner.ts';
import { fetchOriginals } from './original-fetch.ts';
import { assertReady, requestSending, toReceipt } from './requests.ts';
import { revisable, revisedText, storeRevised } from './revise-draft.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function draftService(context: ServiceContext): WriteServices['drafts'] {
  const { home, db, now, checkpoint } = context;
  const stored = (id: string) => required(getDraft(db, id), 'draft');
  const view = (id: string) => readTransaction(db, () => viewDraft(db, stored(id)));
  /** A refusal is thrown after its row in the log was stored. */
  const accepted = <T>(answer: { value: T } | { refused: MailtrixError }): T => { if ('refused' in answer) throw answer.refused; return answer.value; };

  return {
    ...attachmentService(context),
    async create(input, files = []) {
      const about = aboutNew('cli', input, now());
      const { draft, account, source } = accepted(await immediateWithRetry(db, () => {
        const account = required(getAccount(db, input.accountId), 'account');
        return refusable(db, about, () => {
          const draft = prepareDraft(db, 'cli', input);
          return { draft, account, source: draft.messageId === null ? null : readSource(db, draft.messageId) };
        });
      }));
      // The row comes with its text and its files, so a command that is cut off leaves nothing half done.
      const staged = await stageLocalFiles(home, files);
      const text = await orDiscard(staged, async () => {
        if (draft.attachOriginal !== 'none') staged.push(...await fetchOriginals(context, account, { messageId: draft.messageId!, selection: draft.attachOriginal, taken: localFiles(staged) }, new AbortController().signal));
        return draft.intent === null ? null
          : (await writeOut(commandRunner(context), account, draft.messageId, { kind: draft.kind, author: 'cli', intent: draft.intent, source, bodyFormat: draft.bodyFormat }, new AbortController().signal)).written;
      });
      if (staged.length > 0) await checkpoint('attachments.fetched');
      await orDiscard(staged, async () => accepted(await new Writer(db, () => {}).run(account, () => refusable(db, about, () => {
        insertDraft(db, { ...draft, state: 'ready', ...text }, now());
        if (staged.length > 0) storeAttachments(db, home, 'cli', stored(draft.id), staged, { settled: true }, now());
        if (draft.saveTo === 'provider') queueSave(db, 'cli', stored(draft.id), now());
      }))));
      if (staged.length > 0) await checkpoint('attachments.stored');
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
        finishedBody({ ...draft, text }, draft.messageId === null ? null : readSource(db, draft.messageId));
        editDraft(db, 'cli', draft, { written: { text, engine: 'given' } }, now());
      });
      return view(id);
    },
    async revise(id, wish) {
      const { seen, account, clean } = readTransaction(db, () => {
        const seen = stored(id);
        return { seen, account: required(getAccount(db, seen.accountId), 'account'), clean: revisable(seen, wish) };
      });
      const text = await revisedText(commandRunner(context), account, seen, clean, new AbortController().signal);
      await immediateWithRetry(db, () => storeRevised(db, 'cli', seen, text, now()));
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
        discardDraft(db, 'cli', draft, now());
        endSavesOf(db, draft.accountId, id, now());
      });
    },
    send: (id) => toReceipt(immediateBlocking(db, () => requestSending({ db, now: now(), actor: 'cli' }, stored(id)))),
  };
}
