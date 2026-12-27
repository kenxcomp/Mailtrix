import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { childEnv } from '../support/system.ts';
import { digest, hub } from './hub-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';
import { bounded } from './write-harness.ts';

for (const checkpoint of ['instructions.written', 'instructions.replaced'] as const) {
  test(`INST-03 recovers after the writer process dies at ${checkpoint}`, bounded, async (t) => {
    const r = await hub(t);
    const initial = r.services.instructions.set('Before crash');
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { createServices } from ${JSON.stringify(new URL('../../src/app/services.ts', import.meta.url).href)};
      import { FakeClock, FakeZone, MemoryCredentialStore } from ${JSON.stringify(new URL('../support/fakes.ts', import.meta.url).href)};
      const services = createServices({
        home: process.env.MAILTRIX_HOME, clock: new FakeClock(), zone: new FakeZone('UTC').read,
        credentials: new MemoryCredentialStore(), kenotexDir: process.env.MAILTRIX_KENOTEX_DIR,
        checkpoint(name) { if (name === ${JSON.stringify(checkpoint)}) process.kill(process.pid, 'SIGKILL'); },
      });
      services.instructions.set('After crash');
      services.close();
    `], { env: childEnv(isolatedEnv(r.home)), encoding: 'utf8', timeout: 5000 });
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const renamed = checkpoint === 'instructions.replaced';
    assert.equal(readFileSync(r.instructionFile, 'utf8'), renamed ? 'After crash' : 'Before crash');
    await r.run();
    assert.equal(r.services.instructions.show().content, renamed ? 'After crash' : 'Before crash');
    const history = r.services.instructions.history();
    assert.equal(history.filter(({ sha256 }) => sha256 === digest('After crash')).length, renamed ? 1 : 0);
    assert.equal(history[0]?.origin, renamed ? 'external' : initial.origin);
  });
}

test('INST-01 an existing instruction file is preserved on the first service open', bounded, async (t) => {
  const { mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createServices } = await import('../../src/app/services.ts');
  const { FakeClock, FakeZone, MemoryCredentialStore } = await import('../support/fakes.ts');
  const { tempDir } = await import('../support/system.ts');
  const home = join(tempDir(t), 'home');
  mkdirSync(home, { mode: 0o700 });
  const path = join(home, 'MAILTRIX.md');
  writeFileSync(path, 'Existing preference', { mode: 0o600 });
  const services = createServices({ home, clock: new FakeClock(), zone: new FakeZone('UTC').read, credentials: new MemoryCredentialStore() });
  t.after(() => services.close());
  assert.equal(services.instructions.show().content, 'Existing preference');
  assert.equal(readFileSync(path, 'utf8'), 'Existing preference');
  assert.equal(services.instructions.history().some(({ origin }) => origin === 'default'), false);
});
