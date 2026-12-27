import type { DatabaseSync } from 'node:sqlite';
import { NEEDED_POLICY, policyCovers } from '../domain/contracts/writes.ts';
import { getAccount } from '../storage/accounts.ts';
import { groupsOf, listBots, type BotRow } from '../storage/chat-bots.ts';
import { readWriteSettings } from '../storage/write-settings.ts';

export interface ChatCheck { name: string; ok: boolean; detail: string }

const STATES: Partial<Record<BotRow['state'], string>> = {
  backoff: 'the service cannot be reached; it is tried again', conflict: 'another program takes the messages of this bot, or it has a webhook; stop that one, the bot is tried again every 5 minutes',
  auth_failed: 'the service refused the login; remove the bot and add it with a new secret', credential_missing: 'its secret is not in the keychain; remove the bot and add it again', credential_unavailable: 'the keychain does not give out its secret; unlock it',
};
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** What `doctor` says about each bot: from the database only, without a request. */
export const checkChats = (db: DatabaseSync, isDaemonRunning: boolean): ChatCheck[] => listBots(db).map((bot) => {
  const { id, kind, content, enabled, discover, state, lastOkAt, lastError, userIds, chatIds, accountIds } = bot;
  const groups = groupsOf(db, bot).length;
  const about = [
    kind, `shows ${content}`, count(userIds.length, 'user'), `${count(chatIds.length, 'chat')}${groups > 0 ? ` (${count(groups, 'group')}: everybody there reads what the bot writes)` : ''}`, count(accountIds.length, 'account'),
    lastOkAt === null ? 'never connected' : `last contact ${new Date(lastOkAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`, ...(lastError === null ? [] : [`last error ${lastError}`]),
    ...accountIds.flatMap((account) => limitsOf(db, account)),
  ].join(', ');
  const name = `chat ${id}`;
  // Its state is the one from before, or none.
  if (!enabled) return { name, ok: true, detail: `disabled, ${about}` };
  const problem = STATES[state];
  if (!isDaemonRunning) return { name, ok: false, detail: `enabled, but no daemon runs: start it with mailtrix daemon run or install; ${problem === undefined ? '' : `when it last ran, ${state}: ${problem}; `}${about}` };
  if (problem !== undefined) return { name, ok: false, detail: `${state}: ${problem}; ${about}` };
  return { name, ok: true, detail: `${discover ? 'only looks for ids, ' : ''}${state}, ${about}` };
});

/** What the user will miss in the chat. No problem, only a choice. */
function limitsOf(db: DatabaseSync, id: string): string[] {
  const account = getAccount(db, id);
  if (!account) return [];
  const { policy } = readWriteSettings(db, id);
  return [...(account.llmProfileId === null ? [`account ${id} has no model, so it takes commands only`] : []), ...(policyCovers(policy, NEEDED_POLICY.archive) ? policyCovers(policy, NEEDED_POLICY.send) ? [] : [`account ${id} has the policy ${policy}, so nothing can be sent or deleted`] : [`account ${id} has the policy ${policy}, so no mail can be changed`])];
}
