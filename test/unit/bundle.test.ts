import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { CredentialLifecycle } from '../../src/app/credential-lifecycle.ts';
import { silentLogger } from '../../src/app/logger.ts';
import { prepareHome } from '../../src/app/paths.ts';
import { encodeBundle, partRefs, readBundle, writeBundle } from '../../src/credentials/bundle.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { watchCredentials } from '../../src/credentials/watched-store.ts';
import { Secret } from '../../src/domain/secret.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeClock, MemoryCredentialStore } from '../support/fakes.ts';
import { tempDir } from '../support/system.ts';

const REF = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const schema = z.object({ value: z.string() });

test('a bundle is cut into whole characters and read back', async () => {
  const store = new MemoryCredentialStore();
  for (const value of ['short', 'x'.repeat(1024 - 78), '密'.repeat(3000), '😀'.repeat(1500), `a${'é'.repeat(2000)}`]) {
    const parts = encodeBundle(REF, { value });
    assert.ok(parts.every(({ secret }) => Buffer.byteLength(secret.reveal()) <= 1024 && !secret.reveal().includes('\ufffd')));
    assert.deepEqual(parts.map(({ ref }) => ref), partRefs(REF, parts.length));
    await writeBundle(store, REF, parts);
    assert.deepEqual(await readBundle(store, REF, parts.length, schema), { value });
  }
  assert.throws(() => encodeBundle(REF, { value: 'x'.repeat(16 * 1024) }), { code: 'credential_too_large' });
});

test('a missing, damaged or foreign part is never a partial secret', async () => {
  const store = new MemoryCredentialStore();
  const parts = encodeBundle(REF, { value: 'v'.repeat(2500) });
  await writeBundle(store, REF, parts);
  const intact = new Map(store.items);
  const missing = { code: 'credential_missing' };
  const damage: (() => void)[] = [
    () => store.items.delete(`${REF}-1`),
    () => store.items.set(`${REF}-1`, store.items.get(`${REF}-1`)!.replace('v', 'w')),
    () => store.items.set(`${REF}-0`, store.items.get(`${REF}-0`)!.replace('v1', 'v2')),
  ];
  for (const change of damage) {
    change();
    await assert.rejects(readBundle(store, REF, parts.length, schema), missing);
    for (const [ref, value] of intact) store.items.set(ref, value);
  }
  await assert.rejects(readBundle(store, REF, parts.length - 1, schema), missing);
  await assert.rejects(readBundle(store, REF, 0, schema), missing);
  await assert.rejects(readBundle(store, REF, parts.length, z.object({ other: z.string() })), missing);
  for (const [ref, value] of intact) store.items.set(ref.replace(REF, OTHER), value);
  await assert.rejects(readBundle(store, OTHER, parts.length, schema), missing);
});

test('a write that ends in the middle leaves no part and no active ref behind', async (t) => {
  const home = prepareHome(join(tempDir(t), 'home'));
  const db = openDatabase(home, 'readwrite');
  t.after(() => db.close());
  const credentials = new MemoryCredentialStore();
  const lifecycle = new CredentialLifecycle({ home, db, clock: new FakeClock(), credentials, logger: silentLogger, actor: 'cli' });
  const value = { value: 'x'.repeat(5000) };
  for (const failAfter of [0, 1, 3, 99]) {
    credentials.failAfterParts = failAfter;
    await assert.rejects(lifecycle.exclusive((steps) => steps.storeBundle('oauth', value, () => assert.fail('committed'))), { code: 'credential_unavailable' });
    assert.equal(credentials.items.size, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM credential_refs').get()!['n'], 0);
  }
  credentials.failAfterParts = null;
  let ref = '';
  assert.equal(await lifecycle.exclusive(async (steps) => { await steps.storeBundle('oauth', value, (created) => { ref = created; }); return 'done'; }), 'done');
  const row = db.prepare('SELECT state, parts FROM credential_refs').get()!;
  assert.deepEqual({ ...row }, { state: 'active', parts: 5 });
  assert.deepEqual(await readBundle(credentials, ref, 5, schema), value);
});

test('a slot keeps the current and the previous value', () => {
  const redactor = createRedactor();
  const secrets = ['first-value', 'second-value', 'third-value'].map((value) => new Secret(value));
  for (const secret of [...secrets, secrets[2]!]) redactor.register(secret, 'a/access_token');
  assert.equal(redactor.redact('first-value second-value third-value'), 'first-value [REDACTED] [REDACTED]');
  redactor.register(new Secret('second-value'), 'other');
  redactor.register(new Secret('fourth-value'), 'a/access_token');
  assert.equal(redactor.redact('second-value fourth-value'), '[REDACTED] [REDACTED]');
});

test('the watched store learns whole items, not the parts of a bundle', async () => {
  const redactor = createRedactor();
  const store = watchCredentials(new MemoryCredentialStore(), redactor);
  await store.setParts([{ ref: `${REF}-0`, secret: new Secret('{') }]);
  await store.get(`${REF}-0`);
  await store.set(REF, new Secret('password'));
  assert.equal(redactor.redact('{password}'), '{[REDACTED]}');
});
