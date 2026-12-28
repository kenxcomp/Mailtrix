import { checkedRule } from '../../app/rulebook-changes.ts';
import type { ChatProposalInput, ConfirmationContent } from '../../domain/contracts/chat-schemas.ts';
import { ruleMatchSchema, type RuleAction } from '../../domain/contracts/schemas.ts';
import { MailtrixError } from '../../domain/errors.ts';
import { getAccount } from '../../storage/accounts.ts';
import { listSections } from '../../storage/section-store.ts';
import { readTransaction } from '../../storage/transaction.ts';
import { propose } from '../confirm.ts';
import type { ChatContext, Turn } from '../context.ts';
import { assertRuleOfChat, replacedNow, ruleOfChat, ruleValue } from '../local-changes.ts';

type RuleProposal = Extract<ChatProposalInput, { action: `rule_${string}` }>;

/** Rules of the active account (plan 4B, section 6.12). The account is never named by the user or a model: the program sets it. */
export async function proposeRule(c: ChatContext, t: Turn, wish: RuleProposal): Promise<string | null> {
  const { db } = c;
  if (wish.action === 'rule_add') {
    const { name, match, action } = wish.rule;
    if (match['account_id'] !== undefined) throw new MailtrixError('invalid_input', 'leave out account_id: a rule from a chat is always for the account of the chat');
    // The program adds the only condition that may be missing.
    const given = ruleMatchSchema.safeParse({ ...match, account_id: t.accountId });
    if (!given.success) throw new MailtrixError('invalid_input', 'the conditions of the rule are not valid');
    const input = { name, match: given.data, action };
    readTransaction(db, () => { assertRuleOfChat(db, t.accountId, checkedRule(db, input).action); });
    const exact = await withFolder(c, t, action);
    return propose(c, t.conversationId, t.inboxId, () => {
      const valid = checkedRule(db, { ...input, action: exact });
      assertRuleOfChat(db, t.accountId, valid.action);
      const section = valid.action.digest_section;
      if (section !== undefined && !listSections(db).some(({ id }) => id === section)) throw new MailtrixError('invalid_input', 'the rule names a digest section that does not exist');
      const value = { name: valid.name, match: valid.match, action: valid.action };
      return { accountId: t.accountId, local: { kind: 'rule_add', content: { value, replaces: null } } };
    });
  }
  const kind = wish.action;
  const seen = readTransaction(db, () => ruleOfChat(db, t.accountId, wish.rule));
  if (kind === 'rule_enable') {
    readTransaction(db, () => { assertRuleOfChat(db, t.accountId, seen.action); });
    await withFolder(c, t, seen.action);
  }
  return propose(c, t.conversationId, t.inboxId, () => {
    const rule = ruleOfChat(db, t.accountId, wish.rule);
    if (kind !== 'rule_remove' && rule.enabled === (kind === 'rule_enable')) throw new MailtrixError('conflict', `the rule is ${rule.enabled ? 'enabled' : 'disabled'} already`);
    if (kind === 'rule_enable') assertRuleOfChat(db, t.accountId, rule.action);
    const value: ConfirmationContent<typeof kind>['value'] = { ...ruleValue(rule), enabled: kind === 'rule_remove' ? rule.enabled : kind === 'rule_enable' };
    return { accountId: t.accountId, local: { kind, content: { value, replaces: replacedNow(db, c.home, { kind, value }) } } };
  });
}

/** Asks the server for the folder of a rule, so that nobody confirms one that does not exist. */
async function withFolder(c: ChatContext, t: Turn, action: RuleAction): Promise<RuleAction> {
  if (action.move_to === undefined || getAccount(c.db, t.accountId)?.provider !== 'imap') return action;
  return { ...action, move_to: await c.ports.findFolder(t.accountId, action.move_to, t.signal) };
}
