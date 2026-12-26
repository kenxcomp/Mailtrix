import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AccountWorker } from '../../src/app/account-worker.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { startScheduler } from '../../src/app/scheduler.ts';
import { Vitals } from '../../src/app/vitals.ts';
import { watchChanges } from '../../src/storage/change-watch.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeClock } from '../support/fakes.ts';
import { tempDir } from '../support/system.ts';

const TICK = 5_000;
const LOOKS = { write: 1, act: 1, search: 1 };

/** The real scheduler and database, with a worker that only counts how often it is asked to look. */
function setup(t: TestContext) {
  const home = prepareHome(join(tempDir(t), 'home'));
  const [db, other] = [openDatabase(home, 'readwrite'), openDatabase(home, 'readwrite')];
  const clock = new FakeClock();
  const vitals = new Vitals();
  const looks = { write: 0, act: 0, search: 0 };
  const logged: string[] = [];
  const state = { due: null as number | null, reload: () => {}, daily: async () => {} };
  const worker = {
    owner: { id: 'a', generation: 'g' }, stopping: vitals.stop, onFollowup: () => {}, dueAt: () => null, triage: async () => {}, wake: async () => {},
    write: async () => { looks.write += 1; },
    act: async () => { looks.act += 1; if (state.due !== null && state.due <= clock.now().getTime()) state.due = null; },
    searchNotices: async () => { looks.search += 1; }, nextOperationAt: () => state.due,
  } as unknown as AccountWorker;
  const tasks: Promise<void>[] = [];
  t.after(async () => { vitals.requestStop(); await Promise.all(tasks); db.close(); other.close(); });
  startScheduler({
    clock, vitals, logger: { log: (_level, event) => { logged.push(event); } }, reloadMs: TICK, reload: () => { state.reload(); return [worker]; },
    channels: { enabled: () => [], deliver: async () => {}, nextDue: () => null }, changed: watchChanges(db), daily: () => state.daily(), track: (task) => { tasks.push(task); },
  });
  /** What the worker was asked for during `ms`. */
  const during = async (ms: number) => { Object.assign(looks, { write: 0, act: 0, search: 0 }); await clock.advance(ms); return { ...looks }; };
  return { db, other, clock, state, logged, looks, during };
}
const change = 'INSERT INTO preferences (text) VALUES (\'x\')';

test('a worker looks once at its start, and idle ticks ask it for nothing until a minute has passed', async (t) => {
  const f = setup(t);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.looks, LOOKS);
  assert.deepEqual(await f.during(55_000), { write: 0, act: 0, search: 0 });
  assert.deepEqual(await f.during(TICK), LOOKS);
  assert.deepEqual(await f.during(60 * 60_000), { write: 60, act: 60, search: 60 });
});

test('what another connection or this one has stored is found within one tick, and once', async (t) => {
  const f = setup(t);
  await f.during(TICK);
  for (const db of [f.other, f.db]) {
    db.exec(change);
    assert.deepEqual(await f.during(TICK), LOOKS);
    assert.deepEqual(await f.during(TICK), { write: 0, act: 0, search: 0 });
  }
});

test('a tick that fails keeps the change for the next one', async (t) => {
  const f = setup(t);
  await f.during(TICK);
  f.other.exec(change);
  f.state.reload = () => { throw new Error('busy'); };
  assert.deepEqual([await f.during(TICK), f.logged], [{ write: 0, act: 0, search: 0 }, ['supervisor.loop_failed']]);
  f.state.reload = () => {};
  assert.deepEqual(await f.during(TICK), LOOKS);
});

test('an operation that becomes due is looked at on time, without a tick', async (t) => {
  const f = setup(t);
  await f.during(TICK);
  f.state.due = f.clock.now().getTime() + 7_000;
  f.other.exec(change);
  await f.during(TICK);
  assert.deepEqual([await f.during(1_000), await f.during(1_000)], [{ write: 0, act: 0, search: 0 }, { write: 0, act: 1, search: 0 }]);
});

test('housekeeping that fails is logged and runs again the next day', async (t) => {
  const f = setup(t);
  let runs = 0;
  f.state.daily = async () => { runs += 1; throw new Error('busy'); };
  await f.clock.advance(24 * 60 * 60_000 + TICK);
  assert.deepEqual([runs, f.logged], [1, ['daily.loop_failed']]);
  await f.clock.advance(24 * 60 * 60_000);
  assert.equal(runs, 2);
});
