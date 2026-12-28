import { existsSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { checkChats } from '../../app/chat-doctor.ts';
import { loadChatSecret } from '../../app/chat-secrets.ts';
import { toSafeResult } from '../../app/error-result.ts';
import { isLocked } from '../../app/lock.ts';
import { assertSafeHome, resolveHome } from '../../app/paths.ts';
import { loadChannelSecret } from '../../app/channel-loader.ts';
import { loadBundle } from '../../app/token-bundle.ts';
import { keychainState } from '../../credentials/keychain.ts';
import { installedNode, nodeWorks } from '../../daemon/launch-agent.ts';
import { EXIT_CODES } from '../../domain/contracts/enums.ts';
import { LIMITS } from '../../domain/contracts/limits.ts';
import { HOME_FILES } from '../../domain/contracts/settings.ts';
import { getStatus, listAccounts, listProfiles } from '../../storage/accounts.ts';
import { listBackups } from '../../storage/backup.ts';
import { listBots } from '../../storage/chat-bots.ts';
import { lastResult, listChannels } from '../../storage/channel-store.ts';
import { inspectDatabase } from '../../storage/database.ts';
import type { Command, CommandContext } from '../context.ts';
import { time } from '../format.ts';
import { checkHub } from './doctor-hub.ts';
import { checkWriting } from './doctor-writes.ts';

export interface Check { name: string; ok: boolean; detail: string }

/** Looks at everything and changes nothing. A home that does not exist yet is not an error. */
export const doctorCommand: Command = {
  async run(context) {
    const home = resolveHome(context.env);
    const checks: Check[] = [checkHome(home)];
    const accounts: Check[] = [];
    if (existsSync(join(home, HOME_FILES.database))) {
      let db: DatabaseSync | null = null;
      try {
        db = inspectDatabase(home);
        checks.push({ name: 'database', ok: true, detail: 'schema is up to date' }, await checkKeychain(context, db), ...checkChannels(db), ...checkWriting(db, Date.now()), ...checkHub(db, home, Date.now()), ...checkChats(db, isLocked(home, HOME_FILES.daemonLock)));
        accounts.push(...checkAccounts(db));
      } catch (error) {
        checks.push({ name: 'database', ok: false, detail: describe(error) });
      } finally {
        db?.close();
      }
    } else {
      checks.push({ name: 'database', ok: true, detail: 'not set up yet' });
    }
    checks.push(checkBackup(home), { name: 'daemon', ok: true, detail: isLocked(home, HOME_FILES.daemonLock) ? 'running' : 'not running' }, await checkLaunchAgent(context.env));

    const all = [...checks, ...accounts];
    context.print({ ok: all.every((c) => c.ok), checks: all }, all.map((c) => `${c.ok ? 'ok     ' : 'PROBLEM'}  ${c.name}: ${c.detail}`).join('\n'));
    if (checks.some((c) => !c.ok)) return EXIT_CODES.unexpected;
    return accounts.some((c) => !c.ok) ? EXIT_CODES.account_failed : EXIT_CODES.ok;
  },
};

function describe(error: unknown): string {
  const { code, message } = toSafeResult(error);
  return `${code}: ${message}`;
}

function checkHome(home: string): Check {
  const name = 'home';
  try {
    assertSafeHome(home);
    if (!existsSync(home)) return { name, ok: true, detail: 'not created yet' };
    const open = [home, ...Object.values(HOME_FILES).map((file) => join(home, file))].filter((path) => existsSync(path) && (statSync(path).mode & 0o077) !== 0);
    return open.length === 0 ? { name, ok: true, detail: 'only you can read it' } : { name, ok: false, detail: `other users have access to ${open.join(', ')}` };
  } catch (error) {
    return { name, ok: false, detail: describe(error) };
  }
}

/** The state of the keychain, and every stored login, key and channel secret, read like the daemon reads them. */
async function checkKeychain({ credentials, redactor, keychain }: CommandContext, db: DatabaseSync): Promise<Check> {
  const deps = { db, credentials, redactor };
  const reads: [name: string, read: () => Promise<unknown>][] = [
    ...listAccounts(db).map((a): [string, () => Promise<unknown>] => [a.id, () => (a.provider === 'imap' ? credentials.get(a.credentialRef) : loadBundle(deps, a))]),
    ...listProfiles(db).flatMap(({ id, credentialRef: ref }): [string, () => Promise<unknown>][] => (ref === null ? [] : [[id, () => credentials.get(ref)]])),
    ...listChannels(db).filter((c) => c.kind !== 'native').map((c): [string, () => Promise<unknown>] => [`channel ${c.id}`, () => loadChannelSecret(deps, c)]),
    ...listBots(db).map((bot): [string, () => Promise<unknown>] => [`chat ${bot.id}`, () => loadChatSecret(deps, bot)]),
  ];
  const state = await keychainState(keychain).catch((error: unknown) => describe(error));
  const problems: string[] = [];
  for (const [name, read] of reads) {
    try { await read(); } catch (error) { problems.push(`${name}: ${toSafeResult(error).code}`); }
  }
  return { name: 'keychain', ok: state === 'unlocked' && problems.length === 0, detail: [state, ...(problems.length > 0 ? problems : [`${reads.length} items readable`])].join('; ') };
}

function checkChannels(db: DatabaseSync): Check[] {
  return listChannels(db).map(({ id, enabled }) => {
    const last = lastResult(db, id);
    const result = last === null ? 'nothing delivered yet' : last.state === 'sent' ? 'the last delivery worked' : `the last delivery failed (${last.reason ?? 'unknown'})`;
    return { name: `channel ${id}`, ok: last?.state !== 'failed', detail: enabled ? result : `disabled, ${result}` };
  });
}

function checkBackup(home: string): Check {
  const all = listBackups(home).map(({ version, written }) => `of version ${version} from before the upgrade, written ${time(written.getTime())}, kept until ${time(written.getTime() + LIMITS.backupKeepMs)}`);
  return { name: 'backup', ok: true, detail: all.join('; ') || 'none' };
}

function checkAccounts(db: DatabaseSync): Check[] {
  return listAccounts(db).map(({ id }) => {
    const { state, errorCode } = getStatus(db, id);
    return { name: `account ${id}`, ok: state === 'ok', detail: state === 'ok' ? 'ok' : `${state}${errorCode && errorCode !== state ? ` (${errorCode})` : ''}` };
  });
}

async function checkLaunchAgent(env: NodeJS.ProcessEnv): Promise<Check> {
  const node = installedNode(env);
  if (node === null) return { name: 'launch agent', ok: true, detail: 'not installed' };
  return (await nodeWorks(node)) ? { name: 'launch agent', ok: true, detail: `uses ${node}` }
    : { name: 'launch agent', ok: false, detail: `${node} does not work any more; run mailtrix daemon install again` };
}
