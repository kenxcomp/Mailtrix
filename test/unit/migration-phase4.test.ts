import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createServices } from '../../src/app/services.ts';
import { listBackups } from '../../src/storage/backup.ts';
import { selfSignedCert } from '../support/certs.ts';
import { FakeImapServer } from '../support/fake-imap.ts';
import { FakeClock, FakeZone, MemoryCredentialStore } from '../support/fakes.ts';
import { createPhase3Home } from '../support/phase3-home.ts';
import { tempDir } from '../support/system.ts';

test('an upgrade from Phase 3 keeps every row, leaves a backup and writes the template', async (t) => {
  const cert = selfSignedCert();
  const server = await FakeImapServer.start({ security: 'tls', ...cert });
  t.after(() => server.stop());
  const clock = new FakeClock();
  const credentials = new MemoryCredentialStore();
  const home = join(tempDir(t), 'home');
  const { tables } = createPhase3Home({ home, server, trustedCertPem: cert.cert, now: clock.now(), credentials });
  const services = createServices({ home, clock, credentials, zone: new FakeZone().read });
  t.after(() => services.close());
  const db = new DatabaseSync(join(home, 'mailtrix.db'), { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get()!['user_version'], 5);
  for (const [name, before] of Object.entries(tables)) {
    const after = db.prepare(`SELECT * FROM "${name}"`).all();
    assert.equal(after.length, before.length, name);
    for (const [i, row] of before.entries()) assert.deepEqual({ ...after[i], ...row }, { ...after[i] }, name);
  }
  assert.deepEqual(services.instructions.history().map(({ origin }) => origin), ['default']);
  const backup = join(home, 'mailtrix.v3.backup.db');
  assert.deepEqual([listBackups(home).map(({ version }) => version), statSync(backup).mode & 0o777], [[3], 0o600]);
  await services.accounts.remove('primary');
  assert.equal(existsSync(backup), false);
});
