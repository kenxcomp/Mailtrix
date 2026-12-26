import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngine } from '../../src/app/engine.ts';
import { createServices } from '../../src/app/services.ts';
import { bounded } from './harness.ts';
import { vendorRig, type VendorRig } from './vendor-harness.ts';

function partKeys(r: VendorRig, id: string) {
  const ref = r.services.accounts.list().find((account) => account.id === id)!.credentialRef;
  const keys = [...r.credentials.items.keys()].filter((key) => key.startsWith(ref + '-')).sort((a, b) =>
    Number(a.slice(ref.length + 1)) - Number(b.slice(ref.length + 1)));
  assert.ok(keys.length > 1);
  assert.deepEqual(keys, keys.map((_, i) => `${ref}-${i}`));
  assert.ok(keys.every((key) => Buffer.byteLength(r.credentials.items.get(key)!) <= 1024));
  return keys;
}

for (const corruption of ['missing', 'swapped', 'foreign'] as const) {
  test(`KEY-03 a ${corruption} bundle part never grants access`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    oauth.clientSecret = 's'.repeat(3000);
    await r.add(oauth, api.address);
    await r.add(oauth, api.address, { id: 'other' });
    await r.services.accounts.test('gmail');
    const [first, second] = partKeys(r, 'gmail');
    if (corruption === 'missing') r.credentials.items.delete(first!);
    if (corruption === 'swapped') {
      const value = r.credentials.items.get(first!)!;
      r.credentials.items.set(first!, r.credentials.items.get(second!)!);
      r.credentials.items.set(second!, value);
    }
    if (corruption === 'foreign') {
      const source = partKeys(r, 'other');
      const target = partKeys(r, 'gmail');
      assert.equal(source.length, target.length);
      for (const [index, key] of target.entries()) r.credentials.items.set(key, r.credentials.items.get(source[index]!)!);
    }
    const count = r.net.sent.length;
    await assert.rejects(r.services.accounts.test('gmail'), { code: 'credential_missing' });
    assert.equal(r.net.sent.length, count);
  });
}

test('KEY-03 interrupted writes after each part preserve the old usable bundle and recover all orphaned items', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  oauth.clientSecret = 's'.repeat(3000);
  await r.add(oauth, api.address);
  const old = [...r.credentials.items];
  const keys = partKeys(r, 'gmail');
  for (let written = 1; written <= keys.length; written += 1) {
    r.credentials.failAfterParts = written;
    const services = createServices(r);
    try {
      await assert.rejects(r.login(oauth, (login) => services.accounts.reauth('gmail', login)), { code: 'credential_unavailable' });
    } finally {
      services.close();
      r.credentials.failAfterParts = null;
    }
    const engine = await createEngine(r);
    await engine.stop();
    assert.deepEqual([...r.credentials.items], old);
    await r.services.accounts.test('gmail');
  }
});

test('KEY-03 the UTF-8 JSON size limit round-trips and one additional byte is refused', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  const scope = 'https://www.googleapis.com/auth/gmail.readonly';
  const issued = oauth.issue(api.address);
  const bytesWithoutSecret = Buffer.byteLength(JSON.stringify({
    access_token: issued.access_token, refresh_token: issued.refresh_token, expires_at: issued.expires_at,
    scopes: [scope], client_secret: '',
  }));
  const room = 16 * 1024 - bytesWithoutSecret;
  oauth.clientSecret = '雪'.repeat(Math.floor(room / 3)) + 's'.repeat(room % 3);
  await r.add(oauth, api.address);
  await r.services.accounts.test('gmail');
  const keys = partKeys(r, 'gmail');
  const stored = keys.map((key) => r.credentials.items.get(key)).join('');
  const json = stored.split('\n').slice(2).join('\n');
  assert.equal(Buffer.byteLength(json), 16 * 1024);
  assert.ok(JSON.parse(json).client_secret === oauth.clientSecret);
  oauth.clientSecret += 's';
  const before = [...r.credentials.items];
  await assert.rejects(r.add(oauth, api.address, { id: 'too-large' }), { code: 'credential_too_large' });
  assert.deepEqual([...r.credentials.items], before);
});
