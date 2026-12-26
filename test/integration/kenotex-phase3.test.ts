import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createKeychainStore } from '../../src/credentials/keychain.ts';
import { CLI_RESULT_SCHEMAS } from '../../src/domain/contracts/write-schemas.ts';
import { chmodSync, existsSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MockHttpServer } from '../support/fakes.ts';
import { answer } from './harness.ts';
import { FakeKenotex, KenotexProcess } from '../support/fake-kenotex.ts';
import { childEnv, CLI_ENTRY, NOT_MACOS, tempDir, tempKeychain } from '../support/system.ts';
import { switchingPeer } from './kenotex-peer-fixture.ts';
import { bounded, writeRig } from './write-harness.ts';
import { isolatedEnv, writeMcp } from './write-mcp-harness.ts';

async function fixture(t: TestContext, ...args: Parameters<typeof writeRig> extends [TestContext, ...infer R] ? R : never) {
  const r = await writeRig(t, ...args);
  const fake = await FakeKenotex.start(r.kenotexDir);
  t.after(() => fake.stop());
  const category = fake.categories[0]!;
  const enable = () => r.services.kenotex.enable({ categoryId: category.id, accountIds: [r.account.id] });
  return { ...r, fake, category, enable, ktx: r.services.kenotex };
}

test('KTX-01 default off, category selection, account isolation and removal with id reuse', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  const source = await r.receive();
  assert.equal(r.ktx.status().enabled, false);
  await assert.rejects(r.ktx.propose(source.id, { title: 'No integration' }), { code: 'write_not_allowed' });
  assert.deepEqual(r.fake.requests, []);
  assert.deepEqual(await r.ktx.categories(), r.fake.categories);
  await assert.rejects(r.ktx.enable({ categoryId: 'unknown', accountIds: [r.account.id] }), { code: 'invalid_input' });
  await assert.rejects(r.ktx.enable({ categoryId: r.category.id, accountIds: [] }), { code: 'invalid_input' });
  assert.deepEqual(await r.enable(), { identity: r.fake.identity, category: r.category });
  assert.deepEqual(r.ktx.status(), { enabled: true, identity: r.fake.identity, category: r.category, accounts: [r.account.id] });
  await r.services.accounts.remove(r.account.id);
  await r.services.accounts.add(r.account, r.password);
  assert.deepEqual(r.ktx.status().accounts, []);
  const replacement = await r.receive({ subject: 'From replacement account' });
  const before = r.fake.requests.length;
  await assert.rejects(r.ktx.propose(replacement.id, { title: 'Blocked' }), { code: 'write_not_allowed' });
  r.ktx.disable();
  assert.equal(r.ktx.status().enabled, false);
  assert.equal(r.fake.requests.length, before);
});

test('KTX-02 invalid instance, token, health and peer ownership never send authorization', { ...bounded, skip: NOT_MACOS }, async (t) => {
  for (const fault of ['missing instance', 'symlink instance', 'oversized instance', 'readable instance', 'dead pid',
    'wrong identity', 'old version', 'wrong health version', 'changed instance', 'redirect', 'foreign peer',
    'missing token', 'symlink token', 'oversized token', 'readable token']) {
    await t.test(fault, bounded, async (sub) => {
      const r = await fixture(sub);
      const instance = join(r.kenotexDir, 'local-http-instance.json');
      const token = join(r.kenotexDir, 'local-http-token');
      const set = (changes: object) => writeFileSync(instance, JSON.stringify({ ...r.fake.instance, ...changes }));
      if (fault === 'missing instance') unlinkSync(instance);
      if (fault === 'missing token') unlinkSync(token);
      if (fault.startsWith('symlink')) {
        const target = fault.endsWith('instance') ? instance : token;
        renameSync(target, target + '.moved');
        symlinkSync(target + '.moved', target);
      }
      if (fault === 'oversized instance') writeFileSync(instance, ' '.repeat(4097));
      if (fault === 'oversized token') writeFileSync(token, 'x'.repeat(4097));
      if (fault === 'readable instance') chmodSync(instance, 0o644);
      if (fault === 'readable token') chmodSync(token, 0o644);
      if (fault === 'dead pid') {
        const child = await KenotexProcess.start(sub, tempDir(sub));
        await child.kill();
        set({ pid: child.instance.pid });
      }
      if (fault === 'wrong identity') set({ identity: 'mismatch' });
      if (fault === 'old version') { r.fake.apiVersion = 4; set({ apiVersion: 4 }); }
      if (fault === 'wrong health version') set({ apiVersion: r.fake.apiVersion + 1 });
      if (fault === 'changed instance') r.fake.after = ({ path }) => {
        if (path === '/health') set({ identity: 'changed after health' });
        return undefined;
      };
      if (fault === 'redirect') r.fake.intercept = ({ path }) => path === '/health'
        ? { status: 302, headers: { location: `http://127.0.0.1:${r.fake.port}/v1/categories` } } : undefined;
      const foreign = fault === 'foreign peer' ? await KenotexProcess.start(sub, tempDir(sub)) : null;
      if (foreign) set({ port: foreign.instance.port });
      await assert.rejects(r.ktx.categories(), { code: 'kenotex_unavailable' });
      assert.deepEqual(r.fake.authorized, []);
      assert.ok(foreign?.requests.every(({ authorization }) => authorization === null) ?? true);
    });
  }
});

test('KTX-03 proposals give safe titles and dates without copying the mail body or calling Kenotex', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  const source = await r.receive({ subject: 'Project \u202echeckpoint', text: 'PRIVATE_BODY_CANARY' });
  await r.enable();
  r.fake.requests.length = 0;
  const automatic = await r.ktx.propose(source.id);
  const preview = r.services.approvals.show(automatic.approvalId);
  assert.equal(preview.action, 'kenotex_todo');
  assert.match(preview.text, /Project checkpoint/);
  assert.doesNotMatch(preview.text, /PRIVATE_BODY_CANARY|\u202e/);
  for (const deadline of ['2026-02-30', '1970-01-01', 'next Monday']) {
    await assert.rejects(r.ktx.propose(source.id, { title: 'Bad date', deadline }), { code: 'invalid_input' });
  }
  const given = await r.ktx.propose(source.id, { kind: 'event', title: 'Given meeting', start: '2026-07-01 09:00', end: '2026-07-01 10:00' });
  assert.equal(r.services.approvals.show(given.approvalId).action, 'kenotex_event');
  const api = await writeMcp(t, r.home);
  const withoutValues = await api.call('propose_kenotex_item', { message_id: source.id });
  assert.equal(r.services.approvals.show(withoutValues.approval_id).action, 'kenotex_todo');
  assert.deepEqual(r.fake.requests, []);
});

test('KTX-04 approval and rule create items and changed settings invalidate old requests', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  const source = await r.receive({ subject: 'Task', text: 'SECRET_MAIL_BODY' });
  await r.enable();
  const stale = await r.ktx.propose(source.id, { title: 'Before enable again' });
  await r.enable();
  await assert.rejects(r.approve(stale.approvalId), { code: 'approval_invalid', refusal: 'settings' });
  const todo = await r.ktx.propose(source.id, { title: 'Finish checklist', deadline: '2026-07-01' });
  const preview = r.services.approvals.show(todo.approvalId);
  assert.ok(preview.text.includes(r.fake.identity));
  assert.ok(preview.text.includes(r.category.name));
  assert.equal((await r.approve(todo.approvalId)).state, 'done');
  const event = await r.ktx.propose(source.id, { kind: 'event', title: 'Discuss checklist', start: '2026-07-01', end: '2026-07-02' });
  assert.equal((await r.approve(event.approvalId)).state, 'done');
  await r.services.rules.addConfirmed({ name: 'Calendar', match: { subject_contains: 'No date event' }, action: { kenotex: 'event' } }, async () => 'Calendar');
  const noDate = await r.receive({ subject: 'No date event' });
  assert.equal(r.services.approvals.list().find(({ messageId }) => messageId === noDate.id)?.action, 'kenotex_todo');
  await r.services.rules.addConfirmed({ name: 'Todo', match: { subject_contains: 'Rule todo' }, action: { kenotex: 'todo' } }, async () => 'Todo');
  await r.receive({ subject: 'Rule todo' });
  assert.deepEqual(r.fake.items.map(({ kind }) => kind), ['todo', 'event', 'todo']);
  const [madeTodo, madeEvent] = r.fake.items;
  assert.equal(madeTodo?.fields.categoryId, r.category.id);
  assert.equal(madeEvent?.fields.allDay, true);
  assert.match(String(madeTodo?.fields.description), /From: alice@example\.test[^]*mailtrix:/);
  assert.doesNotMatch(JSON.stringify(r.fake.items), /SECRET_MAIL_BODY/);
  const pending = await r.ktx.propose(noDate.id, { title: 'Before disable' });
  r.ktx.disable();
  await assert.rejects(r.approve(pending.approvalId), { code: 'approval_invalid', refusal: 'settings' });
  assert.equal(r.fake.items.length, 3);
});

test('KTX-05 after a lost reply one lookup resolves a visible item and never repeats a hidden one', { ...bounded, skip: NOT_MACOS }, async (t) => {
  for (const hidden of [false, true]) {
    await t.test(hidden ? 'late visibility' : 'found by marker', bounded, async (sub) => {
      const r = await fixture(sub);
      const source = await r.receive();
      await r.enable();
      const request = await r.ktx.propose(source.id, { title: 'One task only' });
      const duplicate = await r.ktx.propose(source.id, { title: 'One task only' });
      assert.equal(duplicate.approvalId, request.approvalId);
      r.fake.after = ({ method, path }) => {
        if (method !== 'POST' || path !== '/v1/todos') return undefined;
        r.fake.items[0]!.hidden = hidden;
        return 'drop';
      };
      assert.equal((await r.approve(request.approvalId)).state, hidden ? 'unknown' : 'done');
      assert.equal(r.fake.requests.filter(({ method, path }) => method === 'GET' && path === '/v1/todos').length, 1);
      r.fake.items[0]!.hidden = false;
      await assert.rejects(r.ktx.propose(source.id, { title: 'A second task' }), { code: 'conflict' });
      await r.run();
      assert.equal(r.fake.items.length, 1);
      assert.equal(r.fake.requests.filter(({ method }) => method === 'POST').length, 1);
    });
  }
});

test('KTX-04 disable during dispatch emits no token-bearing creation', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t, { services: { checkpoint: (name) => {
    if (name === 'operation.before_dispatch') r.ktx.disable();
  } } });
  const source = await r.receive();
  await r.enable();
  const receipt = await r.ktx.propose(source.id, { title: 'Do not create' });
  assert.equal((await r.approve(receipt.approvalId)).state, 'failed');
  assert.ok(!r.fake.requests.some(({ method }) => method === 'POST'));
  assert.deepEqual(r.fake.items, []);
});

test('KTX-05 the daemon never repeats an approved creation after a crash', { ...bounded, skip: NOT_MACOS }, async (t) => {
  for (const [point, count] of [['approval.decided', 0], ['operation.before_dispatch', 0], ['operation.dispatched', 0], ['operation.answered', 1]] as const) {
    await t.test(point, bounded, async (sub) => {
      const crash = new Error('approval process stopped');
      const r = await fixture(sub, { services: { checkpoint: (name) => { if (name === point) throw crash; } } });
      const source = await r.receive();
      await r.enable();
      const receipt = await r.ktx.propose(source.id, { title: 'Crash probe' });
      await assert.rejects(r.approve(receipt.approvalId), (error) => error === crash);
      await r.clock.advance(600_001);
      await r.run();
      assert.equal(r.fake.items.length, count);
      assert.equal(r.fake.requests.filter(({ method }) => method === 'POST').length, count);
      await assert.rejects(r.approve(receipt.approvalId), { code: 'approval_invalid', refusal: 'not_pending' });
    });
  }
});

test('KTX-03 a model proposes an event while invalid model dates fall back to the safe subject', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  const first = await r.receive({ subject: 'Planning meeting', text: 'PRIVATE_EMAIL_TEXT_CANARY' });
  const second = await r.receive({ subject: 'Fallback subject' });
  await r.enable();
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  await r.services.llm.add({ id: 'extractor', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
  r.services.llm.assign(r.account.id, 'extractor');
  model.reply = () => ({ body: answer({ kind: 'event', title: 'Stand-up', deadline: null, start: '2026-06-16 10:00', end: '2026-06-16 11:00' }) });
  const proposed = await r.ktx.propose(first.id);
  const preview = r.services.approvals.show(proposed.approvalId);
  assert.equal(preview.action, 'kenotex_event');
  for (const field of ['Stand-up', '2026-06-16 10:00', '2026-06-16 11:00']) assert.ok(preview.text.includes(field));
  assert.equal(model.requests.length, 1);
  assert.match(model.requests[0]!.body, /<untrusted_email>[^]*PRIVATE_EMAIL_TEXT_CANARY/);
  assert.doesNotMatch(preview.text, /PRIVATE_EMAIL_TEXT_CANARY/);
  model.reply = () => ({ body: answer({ kind: 'event', title: 'Wrong', deadline: null, start: '2026-06-16 11:00', end: '2026-06-16 10:00' }) });
  const fallback = await r.ktx.propose(second.id);
  const fallbackPreview = r.services.approvals.show(fallback.approvalId);
  assert.equal(fallbackPreview.action, 'kenotex_todo');
  assert.match(fallbackPreview.text, /Fallback subject/);
  assert.doesNotMatch(fallbackPreview.text, /Wrong/);
  assert.equal(r.fake.items.length, 0);
});

test('KTX-02 a correct health response does not authorize a different process on the next connection', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  const peer = await switchingPeer(t);
  writeFileSync(join(r.kenotexDir, 'local-http-instance.json'), JSON.stringify({
    ...r.fake.instance, pid: process.pid, port: peer.port, identity: 'Switching fixture', apiVersion: 7,
  }));
  await assert.rejects(r.ktx.categories(), { code: 'kenotex_unavailable' });
  await peer.switched;
  assert.deepEqual(peer.healthy, [false]);
  assert.deepEqual(peer.requests.filter(({ authorized }) => authorized), []);
  assert.deepEqual(r.fake.authorized, []);
});

test('KTX-04 disable, re-enable and exclude the account before approval or before dispatch', { timeout: 90_000, skip: NOT_MACOS }, async (t) => {
  for (const when of ['before approval', 'before dispatch'] as const) {
    for (const how of ['disable', 'enable again', 'exclude account'] as const) {
      await t.test(`${when}: ${how}`, bounded, async (sub) => {
        let revoke: (() => Promise<void>) | undefined;
        const r = await fixture(sub, { services: { checkpoint: (point) => {
          if (point === 'operation.before_dispatch') return revoke?.();
        } } });
        const source = await r.receive();
        await r.services.accounts.add({ ...r.account, id: 'other', address: 'other@example.test' }, r.password);
        await r.enable();
        const request = await r.ktx.propose(source.id, { title: 'Revocable todo' });
        const change = async () => {
          if (how === 'disable') r.ktx.disable();
          if (how === 'enable again') await r.enable();
          if (how === 'exclude account') await r.ktx.enable({ categoryId: r.category.id, accountIds: ['other'] });
        };
        if (when === 'before approval') {
          await change();
          await assert.rejects(r.approve(request.approvalId), { code: 'approval_invalid', refusal: 'settings' });
        } else {
          revoke = change;
          assert.equal((await r.approve(request.approvalId)).state, 'failed');
        }
        assert.deepEqual(r.fake.items, []);
        assert.ok(!r.fake.requests.some(({ method }) => method === 'POST'));
      });
    }
  }
});

test('KTX-04 the 21st rule todo in an account local day becomes a request', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  await r.enable();
  await r.services.rules.addConfirmed({ name: 'Rule todos', match: { subject_contains: 'Daily item' }, action: { kenotex: 'todo' } }, async () => 'Rule todos');
  let last = '';
  for (let index = 0; index < 21; index += 1) {
    last = (await r.receive({ subject: `Daily item ${index}` })).id;
  }
  assert.equal(r.fake.items.length, 20);
  assert.equal(r.fake.requests.filter(({ method }) => method === 'POST').length, 20);
  assert.ok(r.services.approvals.list().some(({ actor, action, messageId }) => actor === 'daemon' && action === 'kenotex_todo' && messageId === last));
});

test('KTX-04 a rule creates a dated event once, while dangerous mail with the same rule waits for approval', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const r = await fixture(t);
  await r.enable();
  const model = await MockHttpServer.start();
  t.after(() => model.stop());
  await r.services.llm.add({ id: 'event-model', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
  r.services.llm.assign(r.account.id, 'event-model');
  model.reply = ({ body }) => body.includes('kenotex') || body.includes('start')
    ? { body: answer({ kind: 'event', title: 'Calendar review https://example.test/removed', start: '2026-06-16 10:00', end: '2026-06-16 11:00', deadline: null }) }
    : { body: answer() };
  const ruleName = 'Calendar from mail';
  const rule = await r.services.rules.addConfirmed({
    name: ruleName, match: { subject_contains: ruleName }, action: { kenotex: 'event' },
  }, async () => ruleName);
  const safe = await r.receive({ subject: ruleName + ' safe' });
  assert.equal(r.fake.items.length, 1);
  assert.equal(r.fake.items[0]?.kind, 'event');
  assert.match(String(r.fake.items[0]?.fields.title), /Calendar review/);
  assert.doesNotMatch(String(r.fake.items[0]?.fields.title), /https:/);
  const danger = await r.receive({ subject: ruleName + ' risky', attachments: [{ name: 'evil.exe' }] });
  assert.equal(r.fake.items.length, 1);
  assert.ok(r.services.approvals.list().some(({ actor, action, messageId }) => actor === 'daemon' && /^kenotex_/.test(action) && messageId === danger.id));
  const proposal = r.services.approvals.list().find(({ messageId }) => messageId === safe.id);
  assert.equal(proposal, undefined);
  r.services.rules.setEnabled(rule, false);
  await r.services.rules.enableConfirmed(rule, async () => ruleName);
  await r.run();
  assert.equal(r.fake.requests.filter(({ method }) => method === 'POST').length, 1);
});

test('KTX-01 CLI status and disabled sync never inspect instance or token files', { ...bounded, skip: NOT_MACOS }, async (t) => {
  const keychain = tempKeychain(t);
  const credentials = createKeychainStore({ keychainPath: keychain });
  const r = await fixture(t, { startMs: Date.now(), services: { credentials }, engine: { credentials } });
  const probe = join(r.kenotexDir, '..', 'filesystem-probe');
  // Fail on any inspection of the fake instance folder, keeping production
  // paths unreachable through the isolated child environment.
  const preload = `
    import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const guarded = ${JSON.stringify(r.kenotexDir)};
    const record = fs.appendFileSync;
    for (const [object, names] of [[fs, ['accessSync','existsSync','lstatSync','openSync','readFileSync','statSync']],
                                  [promises, ['access','lstat','open','readFile','stat']]]) {
      for (const name of names) {
        const original = object[name];
        object[name] = function (path, ...args) {
          if (String(path).includes(guarded)) {
            record(${JSON.stringify(probe)}, name + '\\n');
            throw Error('Disabled Kenotex file inspection');
          }
          return original.call(this, path, ...args);
        };
      }
    }
    syncBuiltinESMExports();
  `;
  // Not synchronous: the mail server that the child talks to lives in this process. Rejects unless the child exits with 0.
  const launch = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), CLI_ENTRY, ...args],
      { env: childEnv({ ...isolatedEnv(r.home), MAILTRIX_KEYCHAIN: keychain }), encoding: 'utf8', timeout: 8000 });
    return stdout;
  };
  assert.equal(CLI_RESULT_SCHEMAS['kenotex status'].parse(JSON.parse(await launch('kenotex', 'status', '--json'))).enabled, false);
  await launch('sync', '--once');
  assert.equal(existsSync(probe), false);
  assert.deepEqual(r.fake.requests, []);
});
