import assert from 'node:assert/strict';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkHub } from '../../src/cli/commands/doctor-hub.ts';
import { tempDir } from '../support/system.ts';
import { HOUR, hubHome, scheduleWorker } from './hub-support.ts';

test('doctor names what keeps instructions, reports and attachments from working', async (t) => {
  const f = hubHome(t);
  const look = () => Object.fromEntries(checkHub(f.db, f.home, f.now()).map(({ name, ok, detail }) => [name, `${ok ? 'ok' : 'PROBLEM'} ${detail}`]));
  f.services.instructions.show();
  assert.deepEqual(look(), { instructions: 'ok revision 1 is in force', attachments: 'ok 0.0 MiB stored' });
  const file = join(f.home, 'MAILTRIX.md');
  writeFileSync(file, 'By hand.');
  assert.match(look()['instructions']!, /^ok .*not in the history/);
  rmSync(file);
  assert.match(look()['instructions']!, /^PROBLEM .*missing.*Revision 1 is in force.* Put it back with: mailtrix instructions rollback 1$/);
  f.services.instructions.rollback('1');
  assert.match(look()['instructions']!, /^ok /);

  f.services.schedules.add({ id: 'r', kind: 'briefing', cron: '0 * * * *', accountIds: ['a'] });
  f.services.schedules.add({ id: 's', kind: 'briefing', cron: '0 * * * *' });
  assert.equal(look()['schedule r'], 'ok no run yet');
  f.services.channels.setEnabled('native', false);
  await f.clock.advance(HOUR);
  await scheduleWorker(f).worker.workOff();
  assert.equal(look()['schedule r'], 'PROBLEM no enabled channel, the last run failed (no_channel)');
  f.services.channels.setEnabled('native', true);
  assert.equal(look()['schedule r'], 'PROBLEM the last run failed (no_channel)');
  f.services.schedules.setEnabled('r', false);
  assert.equal(look()['schedule r'], 'ok disabled');

  const path = join(tempDir(t), 'a.txt');
  writeFileSync(path, 'text');
  await f.services.drafts.create({ accountId: 'b', kind: 'new', to: ['x@corp.test'], subject: 's', body: 'b' }, [path]);
  assert.match(look()['attachments']!, /^ok/);
  const store = join(f.home, 'attachments');
  rmSync(join(store, readdirSync(store)[0]!));
  assert.match(look()['attachments']!, /^PROBLEM .*1 file that a draft or request needs is missing/);
  await f.services.accounts.remove('a');
  assert.equal(look()['schedule r'], 'PROBLEM disabled, no enabled account');
  assert.match(look()['schedule s']!, /^PROBLEM the last run failed/);
});
