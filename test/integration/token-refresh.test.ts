import assert from 'node:assert/strict';
import test from 'node:test';
import { silentLogger } from '../../src/app/logger.ts';
import { createTokenSource, type TokenCheckpoint } from '../../src/app/token-source.ts';
import { createRedactor } from '../../src/credentials/redactor.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { FakeChannels, WEBHOOK_URL } from '../support/fake-channels.ts';
import { mail } from '../support/mail.ts';
import { bounded, cycle } from './harness.ts';
import { vendorRig, type VendorRig } from './vendor-harness.ts';

function tokenReader(t: Parameters<typeof vendorRig>[0], r: VendorRig, checkpoint?: (name: TokenCheckpoint) => Promise<void>) {
  const db = openDatabase(r.home, 'readwrite');
  t.after(() => db.close());
  return createTokenSource({
    home: r.home, db, credentials: r.credentials, clock: r.clock, http: r.http,
    redactor: createRedactor(), logger: silentLogger, actor: 'daemon', ...(checkpoint ? { checkpoint } : {}),
  });
}

test('OAUTH-05 parallel callers share refresh, retain omitted token and keep the generation running', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const owner = r.services.accounts.list()[0]!;
  const reader = tokenReader(t, r).forAccount(owner);
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  const signal = new AbortController().signal;
  const old = (await reader.get(signal)).reveal();
  await r.clock.advance(56 * 60_000);
  const concurrent = await Promise.all(Array.from({ length: 20 }, () => reader.get(signal)));
  const access = concurrent[0]!.reveal();
  assert.ok(access !== old && concurrent.every((secret) => secret.reveal() === access));
  assert.equal(oauth.tokenRequests('refresh_token').length, 1);
  const initialRefresh = oauth.tokenRequests('refresh_token')[0]!.get('refresh_token');
  oauth.rotates = false;
  await r.clock.advance(56 * 60_000);
  await reader.get(signal);
  const rotated = oauth.tokenRequests('refresh_token')[1]!.get('refresh_token');
  assert.ok(rotated && rotated !== initialRefresh);
  await r.clock.advance(56 * 60_000);
  await reader.get(signal);
  assert.equal(oauth.tokenRequests('refresh_token')[2]!.get('refresh_token'), rotated);
  assert.equal(r.services.accounts.list()[0]!.generation, owner.generation);
  api.deliver(mail({ subject: 'after refresh' }));
  await cycle(engine, 'outlook');
  assert.deepEqual(r.visible(), ['after refresh']);
});

for (const mutation of ['reauth', 'remove', 'refresh'] as const) for (const failure of [false, true]) {
  test(`OAUTH-06 a stale ${failure ? 'failed' : 'successful'} refresh cannot overwrite ${mutation}`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    await r.clock.advance(56 * 60_000);
    let first = true;
    const answered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    if (failure) oauth.host.intercept = ({ body }) => {
      if (new URLSearchParams(body).get('grant_type') !== 'refresh_token') return;
      oauth.host.intercept = () => undefined;
      return { status: 400, json: { error: 'invalid_grant' } };
    };
    const owner = r.services.accounts.list()[0]!;
    const signal = new AbortController().signal;
    const slow = tokenReader(t, r, async (name) => {
      if (name === 'oauth.refresh_answered' && first) {
        first = false;
        answered.resolve();
        await release.promise;
      }
    }).forAccount(owner).get(signal);
    const result = slow.then((token) => ({ token }), (error: unknown) => ({ error }));
    await Promise.race([answered.promise, result.then(() => assert.fail('refresh ended before the checkpoint'))]);
    if (mutation === 'reauth') await r.reauth(oauth);
    if (mutation === 'remove') await r.services.accounts.remove(owner.id);
    if (mutation === 'refresh') await tokenReader(t, r).forAccount(owner).get(signal);
    const before = r.rows('SELECT * FROM accounts');
    const items = [...r.credentials.items];
    release.resolve();
    const settled = await result;
    if (mutation === 'refresh') assert.ok('token' in settled);
    else assert.equal('error' in settled && (settled.error as { code?: string }).code, 'conflict');
    assert.deepEqual(r.rows('SELECT * FROM accounts'), before);
    assert.deepEqual([...r.credentials.items], items);
    assert.deepEqual(r.rows("SELECT id FROM notifications WHERE state IN ('pending','sending')"), []);
  });
}

for (const error of ['invalid_grant', 'invalid_client', 'interaction_required', 'invalid_scope'] as const) {
  test(`OAUTH-07 ${error} sends one notice per channel and reauth keeps mail and cursor`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.gmail();
    const channels = await FakeChannels.start(r.net);
    await r.add(oauth, api.address);
    await r.services.channels.add({ id: 'hook', kind: 'webhook' }, { url: WEBHOOK_URL });
    api.deliver(mail({ subject: 'known' }), { receivedAt: new Date(r.clock.now().getTime() - 1000) });
    const engine = await r.engine();
    await cycle(engine, 'gmail');
    const cursor = r.rows('SELECT id, cursor FROM mailbox_epochs');
    await r.clock.advance(56 * 60_000);
    oauth.host.intercept = ({ body }) => new URLSearchParams(body).get('grant_type') === 'refresh_token'
      ? { status: 400, json: { error } } : undefined;
    await engine.runOnce({ force: true });
    assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='gmail'"), [{ state: 'auth_failed' }]);
    assert.equal(r.notifier.delivered.length, 1);
    assert.equal(channels.webhook.requests.length, 1);
    const count = r.net.sent.length;
    await engine.runOnce({ force: true });
    assert.equal(r.net.sent.length, count);
    await r.reauth(oauth);
    assert.deepEqual(r.rows('SELECT id, cursor FROM mailbox_epochs'), cursor);
    assert.deepEqual(r.visible(), ['known']);
    await cycle(engine, 'gmail');
    assert.equal(r.notifier.delivered.length, 1);
    assert.equal(channels.webhook.requests.length, 1);
  });
}

test('OAUTH-07 a temporary refresh failure recovers and an API refusal forces one refresh', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const engine = await r.engine();
  await cycle(engine, 'outlook');
  oauth.expireAccess();
  await cycle(engine, 'outlook');
  assert.equal(oauth.tokenRequests('refresh_token').length, 1);
  await r.clock.advance(56 * 60_000);
  oauth.host.intercept = () => ({ status: 400, json: { error: 'temporarily_unavailable' } });
  await engine.runOnce({ force: true });
  assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='outlook'"), [{ state: 'backoff' }]);
  oauth.host.intercept = () => undefined;
  await r.clock.advance(60_000);
  await engine.runOnce();
  assert.equal(oauth.tokenRequests('refresh_token').length, 3);
  assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='outlook'"), [{ state: 'ok' }]);
  assert.equal(r.notifier.delivered.length, 0);
});

test('OAUTH-06 a reader retries if its bundle is retired before the final part is read', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const owner = r.services.accounts.list()[0]!;
  const reader = tokenReader(t, r).forAccount(owner);
  const competing = tokenReader(t, r).forAccount(owner);
  const signal = new AbortController().signal;
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const original = r.credentials.get.bind(r.credentials);
  let paused = false;
  r.credentials.get = async (ref) => {
    if (!paused && ref.startsWith(owner.credentialRef)) {
      paused = true;
      started.resolve();
      await released.promise;
    }
    return original(ref);
  };
  t.after(() => { r.credentials.get = original; released.resolve(); });
  const reading = reader.get(signal);
  void reading.catch(() => {});
  await Promise.race([started.promise, reading.then(() => assert.fail('bundle read never paused'))]);
  await r.clock.advance(56 * 60_000);
  const newer = await competing.get(signal);
  assert.ok(r.services.accounts.list()[0]!.credentialRef !== owner.credentialRef);
  released.resolve();
  assert.ok((await reading).reveal() === newer.reveal());
  assert.equal(oauth.tokenRequests('refresh_token').length, 1);
});

for (const point of ['oauth.refresh_answered', 'credential.ref_created', 'credential.item_written', 'credential.committed', 'credential.before_cleanup'] as const) {
  test(`OAUTH-06 a crash at ${point} leaves a usable login after recovery without orphaned parts`, bounded, async (t) => {
    const r = vendorRig(t);
    const { oauth, api } = await r.graph();
    await r.add(oauth, api.address);
    const owner = r.services.accounts.list()[0]!;
    await r.clock.advance(56 * 60_000);
    const crash = new Error('refresh checkpoint');
    const first = tokenReader(t, r, async (name) => {
      if (name === point) throw crash;
    }).forAccount(owner);
    await assert.rejects(first.get(new AbortController().signal), (error) => error === crash);
    const recovered = await r.engine();
    await cycle(recovered, 'outlook');
    const active = r.rows("SELECT ref, state, parts FROM credential_refs WHERE kind='oauth'");
    assert.equal(active.length, 1);
    assert.equal(active[0]!.state, 'active');
    assert.equal(r.credentials.items.size, active[0]!.parts);
    assert.ok([...r.credentials.items.keys()].every((name) => name.startsWith(String(active[0]!.ref) + '-')));
    assert.equal(r.services.accounts.list()[0]!.generation, owner.generation);
    assert.equal(r.notifier.delivered.length, 0);
  });
}

test('OAUTH-06 reauth can commit after a refresh from the same generation changes its ref', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const owner = r.services.accounts.list()[0]!;
  await r.clock.advance(56 * 60_000);
  const exchange = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  oauth.host.intercept = async ({ body }) => {
    if (new URLSearchParams(body).get('grant_type') !== 'authorization_code') return;
    exchange.resolve();
    await release.promise;
  };
  const reauth = r.reauth(oauth);
  void reauth.catch(() => {});
  try {
    await Promise.race([exchange.promise, reauth.then(() => assert.fail('reauth never reached code exchange'))]);
    const reader = tokenReader(t, r).forAccount(owner);
    await reader.get(new AbortController().signal);
    const refreshed = r.services.accounts.list()[0]!;
    assert.equal(refreshed.generation, owner.generation);
    assert.notEqual(refreshed.credentialRef, owner.credentialRef);
    release.resolve();
    await reauth;
    const current = r.services.accounts.list()[0]!;
    assert.notEqual(current.generation, owner.generation);
    assert.notEqual(current.credentialRef, refreshed.credentialRef);
    assert.ok([...r.credentials.items.keys()].every((key) => key.startsWith(current.credentialRef + '-')));
    await r.services.accounts.test('outlook');
  } finally {
    release.resolve();
  }
});

test('OAUTH-06 a winning refresh repairs an earlier permanent failure of the same generation', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  const owner = r.services.accounts.list()[0]!;
  await r.clock.advance(56 * 60_000);
  const answered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  const success = tokenReader(t, r, async (name) => {
    if (name === 'oauth.refresh_answered') {
      answered.resolve();
      await release.promise;
    }
  }).forAccount(owner).get(signal);
  void success.catch(() => {});
  try {
    await Promise.race([answered.promise, success.then(() => assert.fail('refresh never reached checkpoint'))]);
    oauth.host.intercept = () => ({ status: 400, json: { error: 'invalid_grant' } });
    await assert.rejects(tokenReader(t, r).forAccount(owner).get(signal), { code: 'auth_failed' });
    assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='outlook'"), [{ state: 'auth_failed' }]);
    oauth.host.intercept = () => undefined;
    release.resolve();
    await success;
    assert.deepEqual(r.rows("SELECT state FROM account_status WHERE account_id='outlook'"), [{ state: 'ok' }]);
    assert.deepEqual(r.rows("SELECT id FROM notifications WHERE kind='system' AND state IN ('pending', 'sending')"), []);
    await cycle(await r.engine(), 'outlook');
    assert.equal(r.notifier.delivered.length, 0);
  } finally {
    release.resolve();
  }
});
