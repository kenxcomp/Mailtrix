import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { createServices, type ServiceCheckpoint } from '../../src/app/services.ts';
import { digestOf } from '../../src/instructions/source.ts';
import { INSTRUCTIONS_TEMPLATE } from '../../src/instructions/template.ts';
import { FakeClock, FakeZone, MemoryCredentialStore, RecordingNotifier } from '../support/fakes.ts';
import { tempDir } from '../support/system.ts';

function setup(t: TestContext, prepare: (home: string) => void = () => {}) {
  const home = tempDir(t);
  prepare(home);
  const deps = { home, clock: new FakeClock(), credentials: new MemoryCredentialStore(), zone: new FakeZone().read };
  const hook = { at: (_name: ServiceCheckpoint): void => {} };
  const open = () => { const services = createServices({ ...deps, checkpoint: (name) => hook.at(name) }); t.after(() => services.close()); return services; };
  const path = join(home, 'MAILTRIX.md');
  return { ...deps, hook, open, path, file: () => readFileSync(path, 'utf8'), edit: (text: string) => writeFileSync(path, text) };
}
const origins = (services: ReturnType<typeof createServices>) => services.instructions.history().map(({ origin }) => origin);

test('a new home gets the template once, and an existing file is never touched', (t) => {
  const fresh = setup(t);
  assert.deepEqual(origins(fresh.open()), ['default']);
  assert.deepEqual([fresh.file(), statSync(fresh.path).mode & 0o777], [INSTRUCTIONS_TEMPLATE, 0o600]);
  assert.deepEqual(origins(fresh.open()), ['default']);
  rmSync(fresh.path);
  const again = fresh.open();
  assert.deepEqual([again.instructions.show().problem, again.instructions.show().content], ['missing', INSTRUCTIONS_TEMPLATE], 'the newest revision stays in force');
  const own = setup(t, (home) => writeFileSync(join(home, 'MAILTRIX.md'), 'mine'));
  const services = own.open();
  assert.deepEqual([own.file(), origins(services), services.instructions.show().revision], ['mine', [], null]);
});

test('a change records a hand edit first, keeps 50 and can be taken back', (t) => {
  const f = setup(t);
  const { instructions } = f.open();
  const first = instructions.set('one\r\n');
  assert.deepEqual([first.origin, first.sha256, f.file()], ['cli', digestOf('one\n'), 'one\n']);
  assert.equal(instructions.set('one\n').revision, first.revision, 'the same text makes no revision');
  f.edit('by hand');
  assert.deepEqual([instructions.show().revision, instructions.show().content], [null, 'by hand']);
  assert.throws(() => instructions.set('mine', { origin: 'edit', basedOn: first.sha256 }), { code: 'conflict' });
  assert.equal(f.file(), 'by hand');
  instructions.set('two', { origin: 'edit', basedOn: digestOf('by hand') });
  const back = instructions.rollback(first.revision);
  assert.deepEqual([back.restoredFrom, f.file()], [first.revision, 'one\n']);
  assert.deepEqual(instructions.history().map(({ origin }) => origin), ['rollback', 'edit', 'external', 'cli', 'default']);
  assert.throws(() => instructions.rollback('999'), { code: 'not_found' });
  for (const bad of ['x'.repeat(16 * 1024 + 1), 'a\0', '\ud800']) assert.throws(() => instructions.set(bad), { code: 'invalid_input' });
  rmSync(f.path);
  assert.deepEqual([instructions.set('one\n').revision, f.file()], [back.revision, 'one\n'], 'the same text repairs the file');
  for (let i = 0; i < 60; i += 1) instructions.set(`text ${i}`);
  assert.deepEqual([instructions.history().length, instructions.show().content], [50, 'text 59']);
});

test('a crash before the rename changes nothing, one before the commit looks like a hand edit', (t) => {
  const f = setup(t);
  const { instructions } = f.open();
  instructions.set('old');
  f.hook.at = (name) => { if (name === 'instructions.written') throw new Error('crash'); };
  assert.throws(() => instructions.set('new'), /crash/);
  assert.deepEqual([f.file(), instructions.show().content], ['old', 'old']);
  f.hook.at = (name) => { if (name === 'instructions.replaced') throw new Error('crash'); };
  assert.throws(() => instructions.set('new'), /crash/);
  f.hook.at = () => {};
  assert.deepEqual([f.file(), instructions.show().revision], ['new', null]);
  instructions.set('newer');
  assert.deepEqual(instructions.history().map(({ origin }) => origin), ['cli', 'external', 'cli', 'default']);
  assert.ok(readdirSync(f.home).filter((name) => name.includes('.tmp-')).length <= 1);
});

test('the daemon records a hand edit once', async (t) => {
  const f = setup(t);
  const services = f.open();
  const engine = await createEngine({ home: f.home, clock: f.clock, credentials: f.credentials, zone: f.zone, notifier: new RecordingNotifier() });
  t.after(() => engine.stop());
  await engine.start();
  f.edit('by hand');
  for (let i = 0; i < 3; i += 1) await f.clock.advance(5_000);
  assert.deepEqual(origins(services), ['external', 'default']);
  assert.deepEqual(services.audit.list().entries.filter(({ event }) => event === 'instructions.changed').map(({ actor, detail }) => [actor, detail['origin']]), [['daemon', 'external']]);
});
