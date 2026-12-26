import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import test, { type TestContext } from 'node:test';
import { simpleParser } from 'mailparser';
import { FakeClock, MockHttpServer } from '../support/fakes.ts';
import { answer } from './harness.ts';
import { writeMcp } from './write-mcp-harness.ts';
import { mail } from '../support/mail.ts';
import { backToInbox, vendorRig } from './vendor-harness.ts';
import { bounded, code, outgoing } from './write-harness.ts';

async function setup(t: TestContext, provider: 'gmail' | 'outlook', logger?: { log: (...args: unknown[]) => void }, label?: string, mailboxes = ['INBOX', ...(label === undefined ? [] : [label])]) {
  const r = vendorRig(t, { timings: { operationTimeoutMs: 2_000, socketIdleTimeoutMs: 500 }, ...(logger && { logger, clock: new FakeClock(Date.now()) }) });
  const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
  const labels = label !== undefined && 'createLabel' in api ? ['INBOX', api.createLabel(label)] : undefined;
  await r.add(oauth, api.address, { mailboxes });
  const first = api.deliver(mail({ subject: 'Thread subject', to: api.address, messageId: '<original@example.test>' }), labels && { labels });
  const engine = await r.engine(logger ? { logger } : {});
  assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
  const id = String(r.rows("SELECT id FROM messages WHERE subject = 'Thread subject'")[0]?.id);
  assert.notEqual(id, 'undefined');
  await r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'gated_send', { login, confirm: async () => provider }));
  return { ...r, api, oauth, first, id, engine, mutations: () => api.host.requests.filter(({ method }) => method !== 'GET'),
    approve: (id: string) => r.services.approvals.approve(id, code) };
}

test('WGMAIL-01 exact Gmail draft, modify, trash and send effects, with a threaded reply', bounded, async (t) => {
  const r = await setup(t, 'gmail');
  const { api, first, id } = r;
  assert.ok('createLabel' in api && 'labels' in first);
  const label = api.createLabel('Later');
  const draft = await r.services.drafts.create({ accountId: 'gmail', kind: 'reply', body: outgoing.body, messageId: id, saveTo: 'provider' });
  assert.ok((await r.engine.runOnce({ force: true })).accounts[0]?.ok);
  const labelRequest = r.services.mail.label(id, 'Later');
  assert.equal((await r.approve(labelRequest.approvalId)).state, 'done');
  assert.ok(first.labels.has(label));
  assert.equal((await r.approve(r.services.mail.archive(id).approvalId)).state, 'done');
  assert.ok(!first.labels.has('INBOX'));
  backToInbox(api, first.id);
  assert.equal((await r.approve(r.services.mail.quarantine(id).approvalId)).state, 'done');
  assert.ok(first.labels.has('SPAM'));
  backToInbox(api, first.id);
  assert.equal((await r.approve(r.services.mail.delete(id).approvalId)).state, 'done');
  assert.ok(first.labels.has('TRASH'));
  backToInbox(api, first.id);
  assert.throws(() => r.services.mail.delete(id, { permanent: true }), { code: 'unsupported' });
  for (const [name, error] of [['INBOX', 'invalid_input'], ['Missing label', 'not_found']]) {
    const count = r.mutations().length;
    try {
      const result = await r.approve(r.services.mail.label(id, name!).approvalId);
      assert.equal(result.outcome, `failed:${error}`);
    } catch (thrown) {
      assert.ok(thrown instanceof Error && 'code' in thrown);
      assert.equal(thrown.code, error);
    }
    assert.equal(r.mutations().length, count);
  }
  assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  assert.deepEqual(r.mutations().map(({ url, method }) => [method, url.pathname.split('/me/')[1]]), [
    ['POST', 'drafts'], ['POST', `messages/${first.id}/modify`], ['POST', `messages/${first.id}/modify`],
    ['POST', `messages/${first.id}/modify`], ['POST', `messages/${first.id}/trash`], ['POST', 'messages/send'],
  ]);
  assert.equal(api.drafts[0]?.threadId, first.threadId);
  assert.equal(api.sent[0]?.threadId, first.threadId);
  const parsed = await simpleParser(api.sent[0]!.raw);
  assert.equal(parsed.subject, 'Re: Thread subject');
  assert.equal(parsed.inReplyTo, '<original@example.test>');
  assert.equal(api.sent.length, 1);
});

test('WGRAPH-01 categories preserve a concurrent change, moves use known destinations and MIME sends once', bounded, async (t) => {
  const r = await setup(t, 'outlook');
  const { api, first, id } = r;
  assert.ok('update' in api && 'categories' in first);
  api.update(first.id, { categories: ['Existing'] });
  let patched = false;
  api.host.intercept = ({ method }) => {
    if (method === 'PATCH' && !patched) {
      patched = true;
      api.update(first.id, { categories: ['Existing', 'Concurrent'] });
    }
    return undefined;
  };
  const label = r.services.mail.label(id, 'Later');
  assert.equal((await r.approve(label.approvalId)).state, 'done');
  assert.deepEqual([...first.categories].sort(), ['Concurrent', 'Existing', 'Later']);
  const patches = r.mutations().filter(({ method }) => method === 'PATCH');
  assert.equal(patches.length, 2);
  assert.ok(patches[0]?.headers['if-match']);
  assert.notEqual(patches[0]?.headers['if-match'], patches[1]?.headers['if-match']);
  const draft = await r.services.drafts.create({ ...outgoing, accountId: 'outlook', saveTo: 'provider' });
  assert.ok((await r.engine.runOnce({ force: true })).accounts[0]?.ok);
  assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  assert.equal((await simpleParser(api.sent[0]!.raw)).subject, outgoing.subject);
  assert.equal(api.drafts.length, 1);
  assert.equal(api.sent.length, 1);
  for (const [destination, make] of [
    ['archive', () => r.services.mail.archive(id)],
    ['junkemail', () => r.services.mail.quarantine(id)],
    ['deleteditems', () => r.services.mail.delete(id)],
  ] as const) {
    assert.equal((await r.approve(make().approvalId)).state, 'done');
    assert.deepEqual(JSON.parse(r.mutations().at(-1)!.body), { destinationId: destination });
    backToInbox(api, first.id);
  }
  assert.equal((await r.approve(r.services.mail.delete(id, { permanent: true }).approvalId)).state, 'done');
  assert.ok(r.mutations().at(-1)?.url.pathname.endsWith('/permanentDelete'));
  assert.ok(r.mutations().every(({ headers }) => /ImmutableId/i.test(String(headers.prefer))));
});

for (const [id, provider] of [['WGMAIL-01', 'gmail'], ['WGRAPH-01', 'outlook']] as const) {
  test(`${id} mail that was moved after the request is left alone`, bounded, async (t) => {
    const r = await setup(t, provider);
    const { api, first, services: { mail: actions } } = r;
    if ('createLabel' in api) api.createLabel('Later');
    const requests = [
      actions.label(r.id, 'Later'), actions.delete(r.id),
      ...(provider === 'outlook' ? [actions.archive(r.id), actions.delete(r.id, { permanent: true })] : []),
    ];
    if ('createFolder' in api) api.move(first.id, api.createFolder('Kept').id);
    else { api.addLabels(first.id, 'SPAM'); api.removeLabels(first.id, 'INBOX'); }
    for (const { approvalId } of requests) assert.equal((await r.approve(approvalId)).outcome, 'gone');
    assert.deepEqual(r.mutations(), []);
    assert.ok(api.messages.has(first.id));
  });
}

test('WGMAIL-01 mail that was archived after the request is left alone, although it keeps a synced label', bounded, async (t) => {
  const r = await setup(t, 'gmail', undefined, 'Work');
  const { api, first, services: { mail: actions } } = r;
  assert.ok('createLabel' in api && 'labels' in first);
  api.createLabel('Later');
  assert.equal(r.rows('SELECT DISTINCT epoch_id FROM message_locations WHERE message_id = ?', Number(r.id)).length, 2);
  const requests = [actions.label(r.id, 'Later'), actions.quarantine(r.id), actions.delete(r.id)];
  api.removeLabels(first.id, 'INBOX');
  const before = [...first.labels];
  for (const { approvalId } of requests) assert.equal((await r.approve(approvalId)).outcome, 'gone');
  assert.deepEqual(r.mutations(), []);
  assert.deepEqual([...first.labels], before);
});

test('WGMAIL-01 mail that came back to the inbox after the request is left alone, unless the inbox is not synced', bounded, async (t) => {
  for (const mailboxes of [['INBOX', 'Work'], ['Work']]) {
    await t.test(mailboxes.join(' and '), bounded, async (sub) => {
      const r = await setup(sub, 'gmail', undefined, 'Work', mailboxes);
      const { api, first, services: { mail: actions } } = r;
      assert.ok('createLabel' in api && 'labels' in first);
      api.createLabel('Later');
      api.removeLabels(first.id, 'INBOX');
      assert.ok((await r.engine.runOnce({ force: true })).accounts[0]?.ok);
      const make = [() => actions.label(r.id, 'Later'), () => actions.archive(r.id), () => actions.quarantine(r.id), () => actions.delete(r.id)];
      const requests = make.map((request) => request());
      const isSynced = mailboxes.includes('INBOX');
      for (const { approvalId } of requests) {
        backToInbox(api, first.id);
        assert.equal((await r.approve(approvalId)).outcome, isSynced ? 'gone' : 'done');
      }
      assert.equal(r.mutations().length, isSynced ? 0 : 4);
    });
  }
});

for (const [id, provider, endpoint] of [['WGMAIL-01', 'gmail', '/messages/send'], ['WGRAPH-01', 'outlook', '/sendMail']] as const) {
  test(`${id} certain status and unclear response faults never duplicate a send`, bounded, async (t) => {
    const r = await setup(t, provider);
    const sends = () => r.mutations().filter(({ url }) => url.pathname.endsWith(endpoint));
    const cases = [
      [401, 'done', false], [403, 'failed', false], [408, 'unknown', false],
      [429, 'failed', false], [503, 'unknown', false], ['drop', 'unknown', false], ['hang', 'unknown', false],
      [408, 'unknown', true], [503, 'unknown', true], ['drop', 'unknown', true], ['hang', 'unknown', true],
    ] as const;
    for (const [status, state, afterEffect] of cases) {
      await r.clock.advance(120_000);
      let hit = false;
      r.api.host.intercept = () => undefined;
      r.api.host.after = () => undefined;
      const fault = ({ url }: { url: URL }) => {
        if (!url.pathname.endsWith(endpoint) || hit) return undefined;
        hit = true;
        if (status === 429) return { status, headers: { 'retry-after': '60' } };
        return typeof status === 'number' ? { status } : status;
      };
      if (afterEffect) r.api.host.after = fault;
      else r.api.host.intercept = fault;
      const before = sends().length;
      const deliveries = r.api.sent.length;
      const draft = await r.services.drafts.create({ ...outgoing, accountId: provider, subject: `Fault ${status} ${afterEffect}` });
      const result = await r.approve(r.services.drafts.send(draft.id).approvalId);
      assert.equal(result.state, state, `${status}, effect=${afterEffect}`);
      if (status === 429) assert.equal(result.outcome, 'failed:rate_limited');
      if (state === 'unknown') assert.equal(result.outcome, 'unknown');
      assert.equal(sends().length - before, status === 401 ? 2 : 1);
      assert.equal(r.api.sent.length - deliveries, afterEffect || status === 401 ? 1 : 0);
    }
  });
}

test('WGRAPH-01 a move that changes the mutable message id is not replayed under that id', bounded, async (t) => {
  const r = await setup(t, 'outlook');
  assert.ok('idsChangeOnMove' in r.api && 'folderId' in r.first);
  r.api.idsChangeOnMove = true;
  const archive = r.services.mail.archive(r.id);
  assert.equal((await r.approve(archive.approvalId)).state, 'done');
  const writes = r.mutations();
  assert.equal(writes.length, 1);
  assert.match(writes[0]!.url.pathname, /\/move$/);
  await assert.rejects(r.approve(archive.approvalId), { code: 'approval_invalid', refusal: 'not_pending' });
  assert.equal(r.mutations().length, 1);
  assert.equal(r.api.messages.get(r.first.id)?.folderId, r.api.wellKnown('archive').id);
});

test('APPR-04 expiry during a paused refresh prevents the write after authorization', bounded, async (t) => {
  const r = await setup(t, 'gmail');
  const draft = await r.services.drafts.create({ ...outgoing, accountId: 'gmail' });
  const receipt = r.services.drafts.send(draft.id);
  const nearExpiry = receipt.expiresAt.getTime() - r.clock.now().getTime() - 1;
  await r.clock.advance(nearExpiry);
  let refreshes = 0;
  r.oauth.host.after = async ({ body }) => {
    if (new URLSearchParams(body).get('grant_type') === 'refresh_token') {
      refreshes += 1;
      await r.clock.advance(2);
    }
    return undefined;
  };
  assert.equal((await r.approve(receipt.approvalId)).outcome, 'failed:approval_invalid');
  assert.equal(refreshes, 1);
  assert.deepEqual(r.mutations(), []);
  assert.equal(r.api.sent.length, 0);
});

test('SEC-10 Gmail and Graph echoed access tokens stay out of draft prompts, MCP, audit and files', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const logs: unknown[] = [];
      const r = await setup(sub, provider, { log: (...args: unknown[]) => { logs.push(args); } });
      const smtpEndpoint = provider === 'gmail' ? '/messages/send' : '/sendMail';
      let authorization = '';
      r.api.host.intercept = ({ url, headers }) => {
        if (!url.pathname.endsWith(smtpEndpoint)) return undefined;
        authorization = String(headers.authorization);
        return { status: 403, json: { error: { message: authorization, status: 'PERMISSION_DENIED' } } };
      };
      const model = await MockHttpServer.start();
      sub.after(() => model.stop());
      model.reply = () => ({ body: answer({ body: 'Model response canary' }) });
      await r.services.llm.add({ id: 'secret-scan', provider: 'openai-compatible', baseUrl: model.url + '/v1', model: 'fixture', runsLocally: true }, null);
      r.services.llm.assign(provider, 'secret-scan');
      const draft = await r.services.drafts.create({ accountId: provider, kind: 'reply', messageId: r.id, intent: 'Write an acknowledgment', includeQuote: false });
      const receipt = r.services.drafts.send(draft.id);
      const outcome = await r.approve(receipt.approvalId).catch((error: unknown) => {
        for (const secret of r.oauth.secrets) {
          assert.ok(!inspect(error, { depth: null }).includes(secret), 'vendor secret absent from errors');
        }
        throw error;
      });
      assert.equal(outcome.state, 'failed');
      assert.match(authorization, /^Bearer /);
      assert.ok(r.oauth.secrets.has(authorization.slice('Bearer '.length)));
      assert.equal(r.mutations().filter(({ url }) => url.pathname.endsWith(smtpEndpoint)).length, 1);
      await r.engine.runOnce({ force: true });
      assert.equal(r.api.sent.length, 0);
      assert.ok(model.requests.length > 0);
      const api = await writeMcp(sub, r.home);
      const listed = await api.call('list_approvals', { all: true });
      const shown = await api.call('get_draft', { draft_id: draft.id });
      const audit = r.rows('SELECT * FROM audit_log');
      const cliOutput = r.services.approvals.show(receipt.approvalId).text;
      const exposed = inspect([
        outcome, r.services.audit.list(), audit, cliOutput, listed, shown, model.requests, logs, r.notifier.delivered,
      ], { depth: null, maxArrayLength: null, maxStringLength: null });
      const disk = readdirSync(r.home, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name)));
      for (const secret of r.oauth.secrets) {
        assert.ok(!exposed.includes(secret), 'vendor secret absent from public surfaces');
        assert.ok(disk.every((file) => !file.includes(secret)), 'vendor secret absent from disk');
      }
      assert.doesNotMatch(JSON.stringify(audit), /Model response canary|Write an acknowledgment/);
    });
  }
});

test('ORG-01 vendor rules act on live mail only and quarantine replaces the rule archive', bounded, async (t) => {
  for (const provider of ['gmail', 'outlook'] as const) {
    await t.test(provider, bounded, async (sub) => {
      const r = vendorRig(sub);
      const { api, oauth } = await (provider === 'gmail' ? r.gmail() : r.graph());
      await r.add(oauth, api.address);
      if ('createLabel' in api) api.createLabel('Later');
      await r.login(oauth, (login) => r.services.accounts.setWritePolicy(provider, 'triage_actions', { login, confirm: async () => provider }));
      for (const [name, match, action] of [
        ['Label', { subject_contains: 'Rule mail' }, { apply_label: 'Later' }],
        ['Archive', { subject_contains: 'Archive' }, { archive: true }],
        ['Quarantine', { subject_contains: 'Quarantine' }, { quarantine: true }],
      ] as const) await r.services.rules.addConfirmed({ name, match, action }, async () => name);
      api.deliver(mail({ subject: 'Rule mail Archive Backfill', to: api.address }), { receivedAt: new Date(r.clock.now().getTime() - 86_400_000) });
      const engine = await r.engine();
      const cycle = async () => assert.ok((await engine.runOnce({ force: true })).accounts[0]?.ok);
      await cycle();
      const writes = () => api.host.requests.filter(({ method }) => method !== 'GET');
      assert.equal(writes().length, 0);
      await r.clock.advance(1000);
      api.deliver(mail({ subject: 'Rule mail Label', to: api.address }));
      api.deliver(mail({ subject: 'Rule mail Archive Quarantine', to: api.address }));
      api.deliver(mail({ subject: 'Archive only', to: api.address }));
      await cycle();
      assert.equal(writes().length, 3);
      assert.deepEqual(r.rows("SELECT kind FROM operations WHERE state='done' ORDER BY kind"), [{ kind: 'archive' }, { kind: 'label' }, { kind: 'quarantine' }]);
      await cycle();
      assert.equal(writes().length, 3);
    });
  }
});

test('WGMAIL-01 fifty 100-unit sends consume the minute and the next send waits for the boundary', { timeout: 90_000 }, async (t) => {
  const r = await setup(t, 'gmail');
  await r.clock.advance(60_000);
  const startedAt = r.clock.now().getTime();
  const sends = () => r.mutations().filter(({ url }) => url.pathname.endsWith('/messages/send'));
  for (let index = 0; index < 50; index += 1) {
    const draft = await r.services.drafts.create({ ...outgoing, accountId: 'gmail', subject: `Quota fixture ${index}` });
    assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  }
  assert.equal(sends().length, 50);
  assert.ok(sends().every(({ at }) => at === startedAt));
  const waiting = Promise.withResolvers<number>();
  const sleep = r.clock.sleep.bind(r.clock);
  r.clock.sleep = (ms, signal) => {
    const pending = sleep(ms, signal);
    waiting.resolve(ms);
    return pending;
  };
  const draft = await r.services.drafts.create({ ...outgoing, accountId: 'gmail', subject: 'Next window' });
  const approval = r.approve(r.services.drafts.send(draft.id).approvalId);
  const wait = await Promise.race([waiting.promise, approval.then(() => assert.fail('Send did not wait for Gmail quota'))]);
  assert.equal(wait, 60_000);
  await r.clock.advance(wait - 1);
  assert.equal(sends().length, 50);
  await r.clock.advance(1);
  assert.equal((await approval).state, 'done');
  assert.equal(sends().at(-1)?.at, startedAt + 60_000);
  assert.equal(r.api.sent.length, 51);
});

test('WGMAIL-01 changing the reply subject omits threadId while retaining the MIME reply headers', bounded, async (t) => {
  const r = await setup(t, 'gmail');
  const draft = await r.services.drafts.create({
    accountId: 'gmail', kind: 'reply', messageId: r.id, body: 'Follow-up', subject: 'A different topic',
  });
  assert.equal((await r.approve(r.services.drafts.send(draft.id).approvalId)).state, 'done');
  const sent = r.mutations().find(({ url }) => url.pathname.endsWith('/messages/send'));
  assert.ok(sent);
  assert.ok(!Object.hasOwn(JSON.parse(sent.body), 'threadId'));
  const parsed = await simpleParser(r.api.sent[0]!.raw);
  assert.equal(parsed.inReplyTo, '<original@example.test>');
  assert.equal(parsed.subject, 'Re: A different topic');
});

test('WGMAIL-01 modify, trash and their preflight reads consume the remaining send quota', { timeout: 90_000 }, async (t) => {
  const r = await setup(t, 'gmail');
  const { api, first } = r;
  assert.ok('labels' in first);
  const { drafts, mail } = r.services;
  const send = async (subject: string) =>
    r.approve(drafts.send((await drafts.create({ ...outgoing, accountId: 'gmail', subject })).id).approvalId);
  for (const [name, repeats, expected, request] of [
    ['modify', 160, 'done', () => mail.quarantine(r.id)],
    ['trash', 100, 'done', () => mail.delete(r.id)],
    ['read', 200, 'gone', () => mail.archive(r.id)],
    ['send', 5, 'gone', () => mail.archive(r.id)],
  ] as const) {
    await t.test(name, async () => {
      await r.clock.advance(60_000);
      const start = r.clock.now().getTime();
      // Repetition makes a one-unit undercharge large enough to admit another preflight read.
      for (let i = 0; i < (name === 'send' ? 49 : 10); i++) assert.equal((await send(`${name} quota filler ${i}`)).state, 'done');
      const sleep = r.clock.sleep.bind(r.clock);
      const waiting = Promise.withResolvers<number>();
      const originalSleep = r.clock.sleep;
      r.clock.sleep = (ms, signal) => {
        waiting.resolve(ms);
        return sleep(ms, signal);
      };
      try {
        const from = api.host.requests.length;
        const perform = async (index: number) => {
          // Make each new request meaningful even if the prior one already changed the remote labels.
          first.labels.add('INBOX');
          first.labels.delete('SPAM');
          first.labels.delete('TRASH');
          const missing = name === 'read' || name === 'send' || (name === 'trash' && index >= repeats);
          api.host.intercept = ({ method }) => missing && method === 'GET' ? { status: 404 } : undefined;
          return r.approve(request().approvalId);
        };
        const fits = repeats;
        for (let index = 0; index < fits; index++) {
          const active = perform(index);
          const result = await Promise.race([active, waiting.promise.then(() => null)]);
          if (!result) {
            await r.clock.advance(60_000);
            await active;
            assert.fail(`${name} request ${index + 1} waited despite fitting in the minute`);
          }
          assert.equal(result.outcome, expected);
        }
        const inWindow = api.host.requests.slice(from).map(({ method }) => method);
        assert.deepEqual(inWindow, [
          ...Array.from({ length: repeats }, () => expected === 'gone' ? ['GET'] : ['GET', 'POST']).flat(),
        ]);
        const pending = perform(fits);
        const wait = await Promise.race([waiting.promise, pending.then(() => assert.fail(`${name} did not wait for quota`))]);
        assert.equal(wait, 60_000);
        await r.clock.advance(wait - 1);
        assert.equal(api.host.requests.length, from + inWindow.length);
        await r.clock.advance(1);
        assert.equal((await pending).outcome, name === 'modify' ? 'done' : 'gone');
        assert.equal(api.host.requests[from + inWindow.length]?.at, start + 60_000);
      } finally {
        api.host.intercept = () => undefined;
        r.clock.sleep = originalSleep;
      }
    });
  }
});

test('WGMAIL-01 Gmail provider drafts charge ten units in the engine budget', { timeout: 90_000 }, async (t) => {
  const r = await setup(t, 'gmail');
  await r.clock.advance(60_000);
  for (let i = 0; i < 501; i++) {
    await r.services.drafts.create({ ...outgoing, accountId: 'gmail', saveTo: 'provider', subject: `Quota draft ${i}` });
  }
  const requests = r.api.host.requests;
  const from = requests.length;
  const start = r.clock.now().getTime();
  const originalSleep = r.clock.sleep;
  const waiting = Promise.withResolvers<number>();
  r.clock.sleep = (ms, signal) => {
    waiting.resolve(ms);
    return originalSleep.call(r.clock, ms, signal);
  };
  const writes = () => requests.slice(from).filter(({ method }) => method === 'POST');
  const drain = async () => {
    for (let attempt = 0; attempt < 501 && writes().length < 501; attempt++) {
      await r.engine.runOnce({ force: true });
    }
  };
  const pending = drain();
  try {
    const wait = await Promise.race([waiting.promise, pending.then(() => assert.fail('The draft at the quota boundary did not wait'))]);
    assert.equal(wait, 60_000);
    const reads = requests.slice(from).filter(({ method }) => method === 'GET').reduce((sum, { url }) => {
      const format = url.searchParams.get('format');
      const resource = url.pathname.split('/me/')[1];
      if (format === 'raw' || format === 'full') return sum + 60;
      if (format === 'minimal') return sum + 20;
      if (resource === 'history') return sum + 2;
      if (resource === 'messages') return sum + 5;
      if (resource === 'labels' || resource === 'profile') return sum + 1;
      assert.fail(`Unexpected Gmail request before the draft quota boundary: ${resource}`);
    }, 0);
    const units = reads + writes().length * 10;
    assert.ok(units <= 5000 && units + 10 > 5000, `First quota wait after ${units} units`);
    assert.ok(writes().every(({ at }) => at === start));
    const count = writes().length;
    const beforeResume = requests.length;
    await r.clock.advance(wait - 1);
    assert.equal(writes().length, count);
    await r.clock.advance(1);
    await pending;
    assert.equal(writes().length, 501);
    assert.equal(writes()[count]?.at, start + 60_000);
    assert.equal(requests[beforeResume]?.method, 'POST');
  } finally {
    r.clock.sleep = originalSleep;
    if (r.clock.now().getTime() < start + 60_000) await r.clock.advance(start + 60_000 - r.clock.now().getTime());
    await pending;
  }
});
