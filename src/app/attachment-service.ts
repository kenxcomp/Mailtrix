import { bytesOf } from '../approval/attachments.ts';
import { MailtrixError } from '../domain/errors.ts';
import { getDraft, type StoredDraft } from '../storage/drafts.ts';
import { getAccount } from '../storage/accounts.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, immediateWithRetry, readTransaction } from '../storage/transaction.ts';
import { Writer } from '../storage/writer.ts';
import { localFiles, orDiscard, stageLocalFiles, storeAttachments, withOriginals, type StagedAttachment } from './attachment-files.ts';
import { placesOf, viewDraft } from './drafts.ts';
import { fetchOriginals } from './original-fetch.ts';
import { assertReady } from './requests.ts';
import { required, type ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

/** The files of a draft. Only the command line can name a local one. */
export function attachmentService(context: ServiceContext): Pick<WriteServices['drafts'], 'attach' | 'detach' | 'attachOriginal'> {
  const { db, home, now, checkpoint } = context;
  const writable = (id: string): StoredDraft => {
    const draft = required(getDraft(db, id), 'draft');
    assertReady(draft);
    return draft;
  };
  const view = (id: string) => readTransaction(db, () => viewDraft(db, required(getDraft(db, id), 'draft')));
  /** `change` gets the draft as it is in the transaction, because another command can have changed it. */
  const store = async (staged: StagedAttachment[], change: () => void, commit: (change: () => void) => Promise<void> = (work) => immediateWithRetry(db, work)): Promise<void> => {
    await checkpoint('attachments.fetched');
    await orDiscard(staged, () => commit(change));
    await checkpoint('attachments.stored');
  };

  return {
    async attach(id, files) {
      if (files.length === 0) throw new MailtrixError('invalid_input', 'name a file to attach');
      const staged = await stageLocalFiles(home, files, bytesOf(writable(id).attachments));
      await store(staged, () => {
        const draft = writable(id);
        storeAttachments(db, home, 'cli', draft, [...draft.attachments, ...staged], { settled: false }, now());
      });
      return view(id);
    },
    detach(id, place) {
      immediateBlocking(db, () => {
        const draft = writable(id);
        required(Number.isInteger(place) ? draft.attachments[place - 1] ?? null : null, 'attachment');
        storeAttachments(db, home, 'cli', draft, draft.attachments.filter((_, index) => index !== place - 1), { settled: false }, now());
      });
      return view(id);
    },
    async attachOriginal(id, chosen) {
      const { account, selection, messageId, taken } = readTransaction(db, () => {
        const draft = writable(id);
        if (draft.kind !== 'forward' || draft.messageId === null) throw new MailtrixError('invalid_input', 'only a forward can have attachments of an original');
        const source = required(readSource(db, draft.messageId), 'message');
        const wish = chosen === undefined && draft.attachOriginal !== 'none' ? draft.attachOriginal : placesOf(chosen ?? 'all', source, true);
        return { account: required(getAccount(db, draft.accountId), 'account'), selection: wish, messageId: draft.messageId, taken: localFiles(draft.attachments) };
      });
      const staged = await fetchOriginals(context, account, { messageId, selection, taken }, new AbortController().signal);
      // What was read belongs to this generation of the account.
      await store(staged, () => {
        const draft = writable(id);
        storeAttachments(db, home, 'cli', draft, withOriginals(draft.attachments, staged), { settled: true, selection }, now());
      }, (change) => new Writer(db, () => {}).run(account, change));
      return view(id);
    },
  };
}
