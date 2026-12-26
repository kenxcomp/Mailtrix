import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MailtrixError } from '../domain/errors.ts';
import { readCategories, type KenotexCategory } from '../kenotex/client.ts';
import { givenItem } from '../kenotex/item.ts';
import { fallbackItem, proposeItem } from '../kenotex/proposal.ts';
import { getAccount } from '../storage/accounts.ts';
import { writeAudit } from '../storage/audit.ts';
import { kenotexCovers, readKenotexSettings, storeKenotexSettings, type KenotexSettings } from '../storage/kenotex-settings.ts';
import { endKenotexOperations } from '../storage/operations.ts';
import { readSource } from '../storage/source-messages.ts';
import { immediateBlocking, immediateWithRetry, readTransaction } from '../storage/transaction.ts';
import { Writer } from '../storage/writer.ts';
import { kenotexOptions } from './action-ports.ts';
import { requestItem } from './kenotex-requests.ts';
import { commandRunner } from './model-runner.ts';
import { toReceipt } from './requests.ts';
import { required, rowId, type ServiceContext } from './service-context.ts';
import type { WriteServices } from './write-services.ts';

export function kenotexService(context: ServiceContext): WriteServices['kenotex'] {
  const { db, now } = context;
  const ask = (expected: string | null) => readCategories(kenotexOptions(context), expected, new AbortController().signal);
  return {
    async enable({ categoryId, accountIds }) {
      const accounts = [...new Set(accountIds)];
      const assertAccounts = () => { for (const id of accounts) required(getAccount(db, id), `account: ${id}`); };
      if (accounts.length === 0) throw new MailtrixError('invalid_input', 'name at least one account whose mail may become items in Kenotex');
      assertAccounts();
      const { identity, categories } = await ask(null);
      const category = categories.find(({ id }) => id === categoryId);
      if (!category) throw new MailtrixError('invalid_input', `Kenotex has no such category; there are: ${listed(categories)}`);
      await immediateWithRetry(db, () => {
        assertAccounts();
        change(db, { identity, category, accounts }, now());
      });
      return { identity, category };
    },
    disable: () => immediateBlocking(db, () => change(db, null, now())),
    status() {
      const { enabled, identity, category, accounts } = readTransaction(db, () => readKenotexSettings(db));
      return { enabled, identity, category, accounts };
    },
    async categories() { return (await ask(readKenotexSettings(db).identity)).categories; },
    async propose(messageId, { kind, ...values } = {}) {
      const { source, account, covered } = readTransaction(db, () => {
        const source = required(readSource(db, rowId(messageId, 'message')), 'message');
        return { source, account: getAccount(db, source.accountId)!, covered: kenotexCovers(readKenotexSettings(db), source.accountId) };
      });
      const owner = { id: account.id, generation: account.generation };
      const given = Object.values(values).some((value) => value !== undefined);
      const item = given ? givenItem({ ...(kind === undefined ? {} : { kind }), ...values }, source.subject, now())
        // No model reads mail for a request that will be refused.
        : covered ? await proposeItem(commandRunner(context), owner, source, kind ?? null, now(), new AbortController().signal) : fallbackItem(source);
      return toReceipt(await new Writer(db, () => {}).run(owner, () => requestItem({ db, now: now(), actor: 'cli' }, source, item)));
    },
  };
}

/** What waits belongs to the old settings, also if the new ones are the same. */
function change(db: DatabaseSync, settings: Omit<KenotexSettings, 'enabled' | 'revision'> | null, now: number): void {
  storeKenotexSettings(db, settings, randomBytes(16).toString('hex'));
  writeAudit(db, { at: now, actor: 'cli', event: 'kenotex.changed', detail: { enabled: settings !== null, ...(settings ? { accounts: settings.accounts.join(' '), category: settings.category!.id } : {}) } });
  endKenotexOperations(db, now);
}

const listed = (categories: readonly KenotexCategory[]): string => categories.slice(0, 50).map(({ id, name }) => `${id} (${name})`).join(', ') || 'none';
