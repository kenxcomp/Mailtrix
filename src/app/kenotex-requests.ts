import { describe, type Item } from '../kenotex/item.ts';
import type { SourceMessage } from '../compose/source.ts';
import type { KenotexContent } from '../domain/contracts/write-schemas.ts';
import { dedupKey } from '../domain/contracts/writes.ts';
import { getAccount } from '../storage/accounts.ts';
import { kenotexCovers, readKenotexSettings, type KenotexSettings } from '../storage/kenotex-settings.ts';
import { isTaken } from '../storage/operations.ts';
import { actionWarnings } from '../approval/warnings.ts';
import { fileRequest, Refusal, type Filed, type Requester } from './requests.ts';
import { required } from './service-context.ts';

/** Asks for one todo or event (plan 3, section 6.9). The MCP process uses this module: it knows no file, token or connection of Kenotex. */
export function requestItem(requester: Requester, source: SourceMessage, item: Item): Filed {
  const { db, now } = requester;
  const action = `kenotex_${item.kind}` as const;
  return fileRequest(requester, { accountId: source.accountId, action, messageId: source.id }, () => {
    const account = required(getAccount(db, source.accountId), 'account');
    const settings = readKenotexSettings(db);
    if (!kenotexCovers(settings, account.id)) throw new Refusal('write_not_allowed', 'this account is not enabled for Kenotex; the user can do that with "mailtrix kenotex enable"');
    if (isTaken(db, account.id, dedupKey.kenotex(action, source.contentKey), now)) throw new Refusal('conflict', `there is a Kenotex ${item.kind} for this message already, or it is not known whether there is`);
    return {
      account, action, source, recipients: [], subject: null, sameAs: ['title', 'deadline', 'start', 'end', 'revision'],
      content: { ...itemContent(item, source, settings), warnings: actionWarnings(action, source) },
    };
  });
}

/** Everything that Kenotex will get, with the settings it is made for. */
export function itemContent({ kind, title, deadline, start, end }: Item, source: SourceMessage, { identity, category, revision }: KenotexSettings): Omit<KenotexContent, 'warnings'> {
  return { title, description: describe(source), deadline, start, end, identity: identity!, category: kind === 'todo' ? category : null, revision };
}
