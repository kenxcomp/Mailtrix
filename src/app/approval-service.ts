import { intactContent } from '../approval/content.ts';
import { getRequest, listRequests, rejectRequest } from '../storage/approvals.ts';
import { withdrawConfirmation } from '../storage/chat-confirmations.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, readTransaction } from '../storage/transaction.ts';
import { toApproval, toPreview } from './approval-view.ts';
import { approve, invalidApproval } from './approve.ts';
import { requestAction, toReceipt, type MailWish } from './requests.ts';
import { categorize } from './user-category.ts';
import { required, rowId, type ServiceContext } from './service-context.ts';
import type { RequestReceipt, WriteServices } from './write-services.ts';

export function approvalService(context: ServiceContext): Pick<WriteServices, 'approvals' | 'mail'> {
  const { db, now } = context;
  const request = (messageId: string, wish: MailWish): RequestReceipt => toReceipt(immediateBlocking(db, () => {
    const source = required(readSource(db, rowId(messageId, 'message')), 'message');
    return requestAction({ db, now: now(), actor: 'cli' }, source, wish);
  }));
  return {
    mail: {
      label: (id, label) => request(id, { action: 'label', label }),
      archive: (id) => request(id, { action: 'archive' }),
      quarantine: (id) => request(id, { action: 'quarantine' }),
      move: (id, folder) => request(id, { action: 'move', folder }),
      setCategory: (id, category) => immediateBlocking(db, () => categorize(db, 'cli', now(), required(readSource(db, rowId(id, 'message')), 'message'), category)),
      delete: (id, { permanent = false } = {}) => request(id, { action: 'delete', permanent }),
    },
    approvals: {
      list: ({ all = false } = {}) => listRequests(db, { all }, now()).map(toApproval),
      show: (id) => readTransaction(db, () => {
        const found = required(getRequest(db, id, now()), 'request');
        const content = intactContent(found.request);
        if (!content) throw invalidApproval('altered');
        return toPreview(db, found, content);
      }),
      approve: (id, confirm) => approve(context, id, confirm),
      reject(id) {
        immediateBlocking(db, () => {
          const { request, status } = required(getRequest(db, id, now()), 'request');
          if (status.state !== 'pending') throw invalidApproval(status.state === 'expired' ? 'expired' : 'not_pending');
          withdrawConfirmation(db, id, 'cli', now());
          rejectRequest(db, 'cli', request, now());
        });
      },
    },
  };
}
