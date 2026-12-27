import type { DatabaseSync } from 'node:sqlite';
import type { RuleAction } from '../../domain/contracts/schemas.ts';
import { NEEDED_POLICY, policyCovers, type SpecialFolder } from '../../domain/contracts/writes.ts';
import type { AccountConfig } from '../../domain/types.ts';
import { listAccounts } from '../../storage/accounts.ts';
import { kenotexCovers, readKenotexSettings, type KenotexSettings } from '../../storage/kenotex-settings.ts';
import { lastItemProblem, unclearOperations } from '../../storage/operations.ts';
import { loadRulebook, type StoredRule } from '../../storage/rulebook.ts';
import { readWriteSettings } from '../../storage/write-settings.ts';
import { isActing } from '../../triage/rule-engine.ts';
import { plainLine } from '../format.ts';
import { UNCLEAR_ADVICE } from '../format-writes.ts';
import type { Check } from './doctor.ts';

/** For how long an unclear result is a problem. Its end is final, so it would stay one for ever. */
const UNCLEAR_MS = 7 * 24 * 60 * 60 * 1000;

/** What `doctor` says about writing. Reads the database only. */
export function checkWriting(db: DatabaseSync, now: number): Check[] {
  const accounts = listAccounts(db);
  const kenotex = readKenotexSettings(db);
  return [
    { name: 'write policies', ok: true, detail: accounts.map(({ id }) => `${id}: ${readWriteSettings(db, id).policy}`).join(', ') || 'no accounts' },
    ...loadRulebook(db).rules.filter(({ enabled, action }) => enabled && isActing(action)).map((rule) => checkRule(db, rule, accounts, kenotex)),
    checkOperations(db, now), checkKenotex(db, kenotex),
  ];
}

function checkRule(db: DatabaseSync, { id, name, match, action, authorization }: StoredRule, accounts: readonly AccountConfig[], kenotex: KenotexSettings): Check {
  const about = `rule ${id}`;
  if (authorization === null) return { name: about, ok: false, detail: `"${plainLine(name)}" does nothing to mail until you confirm it: mailtrix rule enable ${id}` };
  const missing = accounts.filter((account) => match.account_id === undefined || match.account_id === account.id)
    .flatMap((account) => missingFor(db, action, account, kenotex).map((what) => `${what} for ${account.id}`));
  return missing.length === 0 ? { name: about, ok: true, detail: `"${plainLine(name)}" acts on mail` } : { name: about, ok: false, detail: `"${plainLine(name)}" cannot do everything; missing: ${missing.join(', ')}` };
}

const MOVES = { apply_label: { kind: 'label', folder: null }, archive: { kind: 'archive', folder: 'archive' }, quarantine: { kind: 'quarantine', folder: 'junk' }, move_to: { kind: 'move', folder: null } } as const satisfies Record<string, { kind: keyof typeof NEEDED_POLICY; folder: SpecialFolder | null }>;

function missingFor(db: DatabaseSync, action: RuleAction, account: AccountConfig, kenotex: KenotexSettings): string[] {
  const { policy, folders } = readWriteSettings(db, account.id);
  const needs: { kind: keyof typeof NEEDED_POLICY; folder: SpecialFolder | null }[] = [
    ...(['apply_label', 'archive', 'quarantine', 'move_to'] as const).filter((name) => action[name] !== undefined).map((name) => MOVES[name]),
    ...(action.draft?.save === 'provider' ? [{ kind: 'save_draft', folder: 'drafts' } as const] : []),
  ];
  return [...new Set([
    ...needs.flatMap(({ kind, folder }) => (!policyCovers(policy, NEEDED_POLICY[kind]) ? [`write policy ${NEEDED_POLICY[kind]}`] : account.provider === 'imap' && folder !== null && !folders[folder] ? [`${folder} folder`] : [])),
    ...(action.kenotex !== undefined && !kenotexCovers(kenotex, account.id) ? ['Kenotex'] : []),
  ])];
}

function checkOperations(db: DatabaseSync, now: number): Check {
  const unclear = unclearOperations(db, now - UNCLEAR_MS, now);
  if (unclear.length === 0) return { name: 'operations', ok: true, detail: 'no unclear results' };
  const named = unclear.slice(0, 10).map(({ kind, accountId, messageId, approvalId }) => `${kind} for ${accountId}${messageId === null ? '' : `, message ${messageId}`}${approvalId === null ? '' : `, request ${approvalId}`}`);
  return { name: 'operations', ok: false, detail: `unknown whether done: ${named.join('; ')}${unclear.length > named.length ? `; and ${unclear.length - named.length} more` : ''}. ${UNCLEAR_ADVICE}` };
}

/** Never asks Kenotex itself: that could raise a question of macOS. */
function checkKenotex(db: DatabaseSync, { enabled, identity, accounts }: KenotexSettings): Check {
  if (!enabled) return { name: 'kenotex', ok: true, detail: 'off' };
  const problem = lastItemProblem(db);
  const settings = `on for ${accounts.join(', ') || 'no account'} with ${plainLine(identity!)}`;
  return { name: 'kenotex', ok: problem !== 'failed:kenotex_unavailable', detail: problem === null ? settings : `${settings}; the last item was not created (${problem})` };
}
