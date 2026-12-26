import assert from 'node:assert/strict';
import test from 'node:test';
import { Secret } from '../../src/domain/secret.ts';
import { POLICY_SCOPES } from '../../src/domain/contracts/oauth.ts';
import { WRITE_POLICIES } from '../../src/domain/contracts/writes.ts';
import type { OAuthLogin } from '../../src/app/login.ts';
import type { FakeOAuth } from '../support/fake-oauth.ts';
import { mail } from '../support/mail.ts';
import { runCli } from '../support/system.ts';
import { backToInbox, vendorRig } from './vendor-harness.ts';
import { bounded, code, outgoing, writeRig } from './write-harness.ts';
import { isolatedEnv } from './write-mcp-harness.ts';

function flow(oauth: FakeOAuth, signal: AbortSignal, authorizations: URL[] = []): OAuthLogin {
  return {
    method: 'loopback', signal,
    prompt: (event) => {
      if (event.kind !== 'url') return;
      authorizations.push(new URL(event.url));
      void oauth.browse(event.url).catch(() => {});
    },
    clientSecret: async () => oauth.clientSecret === null ? null : new Secret(oauth.clientSecret),
  };
}

test('WPOL-01 local drafts work at every level, and the mailbox gate precedes connection', bounded, async (t) => {
  for (const [index, policy] of WRITE_POLICIES.entries()) {
    await t.test(policy, bounded, async (sub) => {
      const r = await writeRig(sub);
      const source = await r.receive();
      const folderTargets: string[] = [];
      for (const name of ['Archive target', 'Quarantine target', 'Trash target', 'Erase target']) {
        folderTargets.push((await r.receive({ subject: name })).id);
      }
      const smtp = await r.smtp();
      if (policy === 'gated_send') await r.configureSmtp(smtp);
      if (policy !== 'read_only') await r.policy(policy);
      const draft = await r.services.drafts.create(outgoing);
      const forward = await r.services.drafts.create({ accountId: r.account.id, kind: 'forward', messageId: source.id, to: outgoing.to });
      const connections = [r.server.commands.length, smtp.connections];
      if (index === 0) {
        await assert.rejects(r.services.drafts.create({ ...outgoing, saveTo: 'provider' }), { code: 'write_not_allowed' });
      } else {
        const provider = await r.services.drafts.create({ ...outgoing, saveTo: 'provider' });
        assert.equal(provider.saveTo, 'provider');
      }
      const approvals = [];
      for (const [allowed, request] of [
        [index >= 2, () => r.services.mail.label(source.id, 'Ready')],
        [index >= 2, () => r.services.mail.archive(folderTargets[0]!)],
        [index >= 2, () => r.services.mail.quarantine(folderTargets[1]!)],
        [index >= 3, () => r.services.mail.delete(folderTargets[2]!)],
        [index >= 3, () => r.services.mail.delete(folderTargets[3]!, { permanent: true })],
        [index >= 3, () => r.services.drafts.send(forward.id)],
        [index >= 3, () => r.services.drafts.send(draft.id)],
      ] as const) {
        if (allowed) approvals.push(request().approvalId);
        else assert.throws(request, { code: 'write_not_allowed' });
      }
      assert.deepEqual([r.server.commands.length, smtp.connections], connections);
      await r.run();
      assert.equal(r.server.mailbox(r.folders.drafts).messages.length, index === 0 ? 0 : 1);
      assert.equal(smtp.deliveries.length, 0);
      for (const approval of approvals) assert.equal((await r.approve(approval)).state, 'done');
      assert.equal(r.server.mailbox(r.folders.archive).messages.length, index >= 2 ? 1 : 0);
      assert.equal(r.server.mailbox(r.folders.junk).messages.length, index >= 2 ? 1 : 0);
      assert.equal(r.server.mailbox(r.folders.trash).messages.length, index === 3 ? 1 : 0);
      assert.equal(smtp.deliveries.length, index === 3 ? 2 : 0);
    });
  }
});

test('WPOL-02 only confirmed raises work, and lowering ends queued saves and requests durably', bounded, async (t) => {
  const r = await writeRig(t);
  const source = await r.receive();
  const id = r.account.id;
  await assert.rejects(r.services.accounts.setWritePolicy(id, 'triage_actions'), { code: 'invalid_input' });
  await assert.rejects(r.services.accounts.setWritePolicy(id, 'triage_actions', { confirm: async () => 'wrong' }), { code: 'invalid_input' });
  const invalid = await runCli(isolatedEnv(r.home), ['account', 'add', '--write-policy', 'gated_send']);
  assert.equal(invalid.code, 2);
  assert.equal(r.services.accounts.writeSettings(id).policy, 'read_only');
  await r.policy('triage_actions');
  const draft = await r.services.drafts.create({ ...outgoing, saveTo: 'provider' });
  const receipt = r.services.mail.label(source.id, 'Ready');
  await r.services.accounts.setWritePolicy(id, 'read_only');
  assert.equal(r.services.drafts.get(draft.id).saveState, 'failed');
  assert.equal(r.services.approvals.show(receipt.approvalId).state, 'rejected');
  assert.ok(r.rows("SELECT id FROM audit_log WHERE approval_id=? AND event='approval.rejected' AND outcome='policy'", receipt.approvalId).length > 0);
  await r.policy('triage_actions');
  await r.run();
  assert.deepEqual(r.changes(), []);
  assert.equal(r.services.approvals.show(receipt.approvalId).state, 'rejected');
});

test('WPOL-03 OAuth requests exactly the scopes of the chosen policy and rejects a partial grant', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const r = vendorRig(sub);
      const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
      const scopes = (url: URL) => url.searchParams.get('scope')?.split(' ').sort();
      assert.deepEqual(scopes((await r.add(oauth, api.address)).authorize), [...POLICY_SCOPES[provider].read_only].sort());
      assert.deepEqual(scopes((await r.reauth(oauth)).authorize), [...POLICY_SCOPES[provider].read_only].sort());
      const unchanged = r.services.accounts.list()[0];
      const stored = [...r.credentials.items];
      await assert.rejects(r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'gated_send', {
        login, confirm: async () => provider,
      }), { error: 'access_denied' }), { code: 'oauth_failed' });
      await assert.rejects(r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'gated_send', {
        login, confirm: async () => provider,
      }), { scope: POLICY_SCOPES[provider].read_only.join(' ') }), { code: 'oauth_scope_missing' });
      assert.deepEqual(r.services.accounts.list()[0], unchanged);
      assert.deepEqual([...r.credentials.items], stored);
      assert.equal(r.services.accounts.writeSettings(provider).policy, 'read_only');
      for (const policy of WRITE_POLICIES.slice(1)) {
        const authorizations: URL[] = [];
        await r.services.accounts.setWritePolicy(provider, policy, {
          confirm: async () => provider, login: flow(oauth, sub.signal, authorizations),
        });
        for (const url of authorizations) assert.deepEqual(scopes(url), [...POLICY_SCOPES[provider][policy]].sort());
        const reauth = await r.reauth(oauth);
        assert.deepEqual(scopes(reauth.authorize), [...POLICY_SCOPES[provider][policy]].sort());
      }
    });
  }
});

test('WPOL-04 after lowering OAuth may retain earlier rights but Mailtrix refuses writes', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const r = vendorRig(sub);
      const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
      await r.add(oauth, api.address);
      await r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'gated_send', { login, confirm: async () => provider }));
      const change = await r.services.accounts.setWritePolicy(provider, 'read_only');
      assert.equal(change.tokenIsWider, true);
      await r.reauth(oauth, provider, { scope: POLICY_SCOPES[provider].gated_send.join(' ') });
      await r.services.accounts.test(provider);
      const before = r.net.sent.length;
      await assert.rejects(r.services.drafts.create({ ...outgoing, accountId: provider, saveTo: 'provider' }), { code: 'write_not_allowed' });
      assert.equal(r.net.sent.length, before);
      await r.reauth(oauth);
      assert.equal(r.services.accounts.writeSettings(provider).grantedPolicy, 'read_only');
      await assert.rejects(r.reauth(oauth, provider, { scope: POLICY_SCOPES[provider].gated_send.join(' ') }), { code: 'oauth_scope_missing' });
      const authorizations: URL[] = [];
      await r.services.accounts.setWritePolicy(provider, 'gated_send', { confirm: async () => provider, login: flow(oauth, sub.signal, authorizations) });
      assert.equal(authorizations.length, 1);
      assert.deepEqual(authorizations[0]?.searchParams.get('scope')?.split(' ').sort(), [...POLICY_SCOPES[provider].gated_send].sort());
    });
  }
});

test('WPOL-05 sync and account test stay read-only at every policy', bounded, async (t) => {
  const r = await writeRig(t);
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  for (const policy of WRITE_POLICIES) {
    await r.policy(policy);
    await r.services.accounts.test(r.account.id);
    await r.receive({ subject: `Sync under ${policy}` });
    assert.ok(!r.server.commands.some(({ name }) => name === 'SELECT'));
    assert.deepEqual(r.changes(), []);
    assert.equal(smtp.count('MAIL'), 0);
  }
  for (const provider of ['gmail', 'outlook'] as const) {
    const v = vendorRig(t);
    const { api, oauth } = await (provider === 'gmail' ? v.gmail() : v.graph());
    await v.add(oauth, api.address);
    const engine = await v.engine();
    for (const policy of WRITE_POLICIES) {
      const before = api.host.requests.length;
      await v.reauth(oauth, provider);
      if (v.services.accounts.writeSettings(provider).policy !== policy) {
        await v.services.accounts.setWritePolicy(provider, policy, { confirm: async () => provider, login: flow(oauth, t.signal) });
      }
      api.deliver(mail({ subject: `Read ${policy}`, to: api.address }));
      assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
      await v.services.accounts.test(provider);
      const requests = api.host.requests.slice(before);
      assert.ok(requests.length > 0);
      assert.ok(requests.every(({ method }) => method === 'GET'));
    }
  }
});

test('WPOL-06 lowering between claim and dispatch prevents sending and does not revive work', bounded, async (t) => {
  const r = await writeRig(t, { services: { checkpoint: async (point) => {
    if (point === 'operation.before_dispatch') await r.services.accounts.setWritePolicy(r.account.id, 'read_only');
  } } });
  const smtp = await r.smtp();
  await r.configureSmtp(smtp);
  await r.policy('gated_send');
  const draft = await r.services.drafts.create(outgoing);
  const receipt = r.services.drafts.send(draft.id);
  assert.equal((await r.approve(receipt.approvalId)).state, 'failed');
  assert.equal(r.services.accounts.writeSettings(r.account.id).policy, 'read_only');
  assert.equal(smtp.count('MAIL'), 0);
  await r.policy('gated_send');
  await r.run();
  assert.equal(smtp.deliveries.length, 0);
});

test('WPOL-06 a concurrent no-op policy command cancels a raise waiting on OAuth', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.gmail();
  await r.add(oauth, api.address);
  const answered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  oauth.host.after = async ({ body }) => {
    if (new URLSearchParams(body).get('grant_type') !== 'authorization_code') return undefined;
    answered.resolve();
    await release.promise;
    return undefined;
  };
  const raise = r.services.accounts.setWritePolicy('gmail', 'gated_send', {
    confirm: async () => 'gmail', login: flow(oauth, t.signal),
  });
  const result = assert.rejects(raise, { code: 'conflict' });
  await Promise.race([answered.promise, result.then(() => assert.fail('raise ended before OAuth answered'))]);
  await r.services.accounts.setWritePolicy('gmail', 'read_only');
  release.resolve();
  await result;
  assert.equal(r.services.accounts.writeSettings('gmail').policy, 'read_only');
  assert.equal(r.services.accounts.writeSettings('gmail').grantedPolicy, 'read_only');
  assert.equal(api.host.count(({ method }) => method !== 'GET'), 0);
});

test('WPOL-01 OAuth providers refuse commands above the current policy before touching the vendor', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const r = vendorRig(sub);
      const { oauth, api } = await (provider === 'gmail' ? r.gmail() : r.graph());
      await r.add(oauth, api.address);
      const engine = await r.engine();
      api.deliver(mail({ to: api.address, subject: 'Policy fixture' }));
      assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
      if ('createLabel' in api) api.createLabel('Later');
      for (const [level, policy] of WRITE_POLICIES.entries()) {
        if (level > 0) await r.services.accounts.setWritePolicy(provider, policy, { confirm: async () => provider, login: flow(oauth, sub.signal) });
        const subject = `Operations at ${policy}`;
        const remote = api.deliver(mail({ to: api.address, subject }));
        assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
        const row = r.rows('SELECT id FROM messages WHERE subject=?', subject)[0];
        assert.ok(row);
        const id = String(row.id);
        const { drafts, mail: actions } = r.services;
        const draft = await drafts.create({ ...outgoing, accountId: provider });
        const forward = await drafts.create({ accountId: provider, kind: 'forward', messageId: id, to: outgoing.to });
        const sent = r.net.sent.length;
        const credentialReads = r.credentials.reads.length;
        const approvals = [];
        for (const [required, request] of [
          [2, () => actions.label(id, 'Later')], [2, () => actions.archive(id)], [2, () => actions.quarantine(id)],
          [3, () => actions.delete(id)], ...(provider === 'outlook' ? [[3, () => actions.delete(id, { permanent: true })] as const] : []), [3, () => drafts.send(draft.id)], [3, () => drafts.send(forward.id)],
        ] as const) {
          if (level < required) assert.throws(request, { code: 'write_not_allowed' });
          else approvals.push(request().approvalId);
        }
        assert.equal(r.net.sent.length, sent);
        assert.equal(r.credentials.reads.length, credentialReads);
        if (level === 0) {
          await assert.rejects(drafts.create({ ...outgoing, accountId: provider, saveTo: 'provider' }), { code: 'write_not_allowed' });
          assert.equal(r.credentials.reads.length, credentialReads);
          assert.equal(r.net.sent.length, sent);
        } else {
          await drafts.create({ ...outgoing, accountId: provider, saveTo: 'provider' });
          assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
          assert.equal(api.drafts.length, level);
        }
        assert.equal(api.sent.length, 0);
        for (const approvalId of approvals) {
          if (api.messages.has(remote.id)) backToInbox(api, remote.id);
          assert.equal((await r.services.approvals.approve(approvalId, code)).state, 'done');
        }
        assert.equal(api.sent.length, level === 3 ? 2 : 0);
      }
    });
  }
});

test('WPOL-06 lowering during an OAuth refresh prevents the old answer from overwriting the new generation', bounded, async (t) => {
  const r = vendorRig(t);
  const { oauth, api } = await r.graph();
  await r.add(oauth, api.address);
  await r.login(oauth, (login) => r.services.accounts.setWritePolicy('outlook', 'gated_send', { login, confirm: async () => 'outlook' }));
  await r.clock.advance(56 * 60_000);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  oauth.host.after = async ({ body }) => {
    if (new URLSearchParams(body).get('grant_type') !== 'refresh_token') return undefined;
    ready.resolve();
    await resume.promise;
    return undefined;
  };
  const pending = r.services.accounts.test('outlook');
  const finish = pending.then(() => null, (error: unknown) => error);
  await Promise.race([ready.promise, finish.then(() => assert.fail('refresh answered before the injected barrier'))]);
  await r.services.accounts.setWritePolicy('outlook', 'read_only');
  const afterLower = r.services.accounts.list()[0];
  const token = [...r.credentials.items];
  resume.resolve();
  const error = await finish;
  assert.ok(error instanceof Error && 'code' in error);
  assert.equal(error.code, 'conflict');
  assert.deepEqual(r.services.accounts.list()[0], afterLower);
  assert.deepEqual([...r.credentials.items], token);
  assert.equal(r.services.accounts.writeSettings('outlook').policy, 'read_only');
});

test('WPOL-03 read-only token refresh requests no write scopes and accepts only a read-only grant', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const r = vendorRig(sub);
      const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
      await r.add(oauth, api.address);
      await r.clock.advance(56 * 60_000);
      await r.services.accounts.test(provider);
      const refresh = oauth.host.requests.map(({ body }) => new URLSearchParams(body)).filter((params) => params.get('grant_type') === 'refresh_token');
      assert.equal(refresh.length, 1);
      const requested = refresh[0]?.get('scope');
      if (requested) assert.deepEqual(requested.split(' ').sort(), [...POLICY_SCOPES[provider].read_only].sort());
      assert.equal(r.services.accounts.writeSettings(provider).grantedPolicy, 'read_only');
      const authorities = api.host.requests.map(({ headers }) => headers.authorization).filter(Boolean);
      assert.ok(authorities.length > 0);
      for (const authorization of authorities) assert.ok(!oauth.allows(authorization, 'gmail.compose', 'gmail.modify', 'Mail.ReadWrite', 'Mail.Send'));
      assert.ok(api.host.requests.every(({ method }) => method === 'GET'));
    });
  }
});
