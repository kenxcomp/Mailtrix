import { existsSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { toSafeResult } from '../../app/error-result.ts';
import { isLocked } from '../../app/lock.ts';
import { assertSafeHome, resolveHome } from '../../app/paths.ts';
import { installedNode, nodeWorks } from '../../daemon/launch-agent.ts';
import { EXIT_CODES } from '../../domain/contracts/enums.ts';
import { HOME_FILES } from '../../domain/contracts/settings.ts';
import { getStatus, listAccounts, listProfiles } from '../../storage/accounts.ts';
import { inspectDatabase } from '../../storage/database.ts';
import type { Command, CommandContext } from '../context.ts';

interface Check { name: string; ok: boolean; detail: string }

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
        checks.push({ name: 'database', ok: true, detail: 'schema is up to date' }, await checkKeychain(context, db));
        accounts.push(...checkAccounts(db));
      } catch (error) {
        checks.push({ name: 'database', ok: false, detail: describe(error) });
      } finally {
        db?.close();
      }
    } else {
      checks.push({ name: 'database', ok: true, detail: 'not set up yet' });
    }
    checks.push({ name: 'daemon', ok: true, detail: isLocked(home, HOME_FILES.daemonLock) ? 'running' : 'not running' }, await checkLaunchAgent(context.env));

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

async function checkKeychain({ credentials }: CommandContext, db: DatabaseSync): Promise<Check> {
  const problems: string[] = [];
  let count = 0;
  for (const { id, credentialRef } of [...listAccounts(db), ...listProfiles(db)]) {
    if (credentialRef === null) continue;
    count += 1;
    try { await credentials.get(credentialRef); } catch (error) { problems.push(`${id}: ${toSafeResult(error).code}`); }
  }
  return { name: 'keychain', ok: problems.length === 0, detail: problems.join('; ') || `${count} items readable` };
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
