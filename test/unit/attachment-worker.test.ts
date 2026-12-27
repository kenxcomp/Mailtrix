import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRequestTools } from '../../src/app/request-tools.ts';
import { openRequestWriter } from '../../src/storage/request-writer.ts';
import type { EngineDeps } from '../../src/app/engine.ts';
import { imapHome } from './support.ts';

const HOUR = 3_600_000;

async function setup(t: TestContext) {
  const f = await imapHome(t);
  const message = f.receive({ subject: 'Files', attachments: [{ name: 'a.txt', type: 'text/plain', content: 'first' }, { name: 'b.txt', type: 'text/plain', content: 'second' }] });
  await (await f.engine()).runOnce({ force: true });
  const agent = openRequestWriter(f.home);
  t.after(() => agent.close());
  const tools = createRequestTools(agent, { clock: f.clock });
  const ask = (more = {}) => tools.create_draft({ account_id: 'a', kind: 'forward', message_id: '1', to: ['bob@x.test'], attach_original: [2], ...more });
  const state = () => f.rows("SELECT attachments_state, coalesce(attachments_error, '-'), attachments_attempts FROM drafts ORDER BY created_at, id");
  const run = async (more: Partial<EngineDeps> = {}) => { const engine = await f.engine(more); await engine.runOnce({ force: true }).finally(() => engine.stop()); };
  return { ...f, message, tools, ask, state, run };
}

test('the daemon fetches what an agent has asked for, and nothing goes out before', async (t) => {
  const f = await setup(t);
  await f.services.accounts.setWritePolicy('a', 'drafts_only', { confirm: async () => 'a' });
  f.server.mailbox('Drafts').specialUse = '\\Drafts';
  await f.services.accounts.setFolder('a', 'drafts', 'Drafts');
  const draft = f.ask({ save_to: 'provider' });
  assert.deepEqual([draft.attachments_state, draft.attachments], ['wanted', []]);
  assert.throws(() => f.tools.send_draft({ draft_id: draft.id }), { code: 'conflict' });
  assert.throws(() => f.services.drafts.save(draft.id), { code: 'conflict' });
  await f.run();
  const ready = f.tools.get_draft({ draft_id: draft.id });
  assert.deepEqual([ready.attachments_state, ready.attachments.map(({ size, type }) => [size, type])], ['ready', [[6, '<untrusted_email>text/plain</untrusted_email>']]]);
  const [saved] = f.server.mailbox('Drafts').messages;
  assert.match(saved!.source.toString(), /filename=b\.txt/, 'the one save came after the files');
  assert.equal(f.server.mailbox('Drafts').messages.length, 1);
});

test('a failure that can pass is tried three times, each later than the one before, and then says why', async (t) => {
  const f = await setup(t);
  f.ask();
  f.server.fault = ({ name, args }) => (name === 'UID FETCH' && args.includes('BODY.PEEK') ? { kind: 'drop' } : undefined);
  await f.run();
  assert.deepEqual(f.state(), ['wanted - 1']);
  await f.run();
  assert.deepEqual(f.state(), ['wanted - 1'], 'not before its time');
  await f.clock.advance(HOUR);
  await f.run();
  await f.clock.advance(HOUR);
  await f.run();
  assert.deepEqual(f.state(), ['failed network_error 3']);
  f.server.fault = () => undefined;
  await f.clock.advance(HOUR);
  await f.run();
  assert.deepEqual(f.state(), ['failed network_error 3']);
  const { id } = f.services.drafts.list()[0]!;
  assert.deepEqual((await f.services.drafts.attachOriginal(id)).attachments.map(({ filename }) => filename), ['b.txt']);
  assert.deepEqual(f.state(), ['ready - 0']);
});

test('another content is final at once, a mail that has only moved is found after the next sync', async (t) => {
  const f = await setup(t);
  f.ask();
  f.db.exec("UPDATE attachments SET filename = 'c.txt' WHERE position = 1");
  await f.run();
  assert.deepEqual(f.state(), ['failed conflict 1']);
  f.db.exec("UPDATE attachments SET filename = 'b.txt' WHERE position = 1; DELETE FROM drafts");
  f.ask();
  f.server.inbox.remove(f.message.uid);
  await f.run();
  assert.deepEqual(f.state(), ['wanted - 1']);
  f.server.inbox.append(f.message.source, { internalDate: f.message.internalDate });
  await f.clock.advance(HOUR);
  await f.run();
  assert.deepEqual(f.state(), ['ready - 0']);
});

test('a login that only the user can repair uses up no attempt', async (t) => {
  const f = await setup(t);
  f.ask();
  f.db.exec("UPDATE account_status SET state = 'auth_failed'");
  await f.run();
  assert.deepEqual(f.state(), ['wanted - 0']);
});

test('after a crash on either side of the commit the draft has its files once, or the next start fetches them', async (t) => {
  for (const [point, state] of [['attachments.fetched', 'wanted - 0'], ['attachments.stored', 'ready - 0']] as const) {
    const f = await setup(t);
    f.ask();
    await assert.rejects(f.run({ checkpoint: (name) => { if (name === point) throw new Error('crash'); } }), /crash/);
    assert.deepEqual(f.state(), [state]);
    await f.run();
    assert.deepEqual([f.state(), f.rows('SELECT count(*) FROM draft_attachments')], [['ready - 0'], ['1']]);
    await f.clock.advance(2 * HOUR);
    await f.run();
    assert.equal(readdirSync(join(f.home, 'attachments')).length, 1);
  }
});

test('a draft that was discarded while its files were read gets none', async (t) => {
  const f = await setup(t);
  const { id } = f.ask();
  await f.run({ checkpoint: (name) => { if (name === 'attachments.fetched') f.services.drafts.discard(id); } });
  assert.deepEqual([f.rows('SELECT count(*) FROM draft_attachments'), readdirSync(join(f.home, 'attachments'))], [['0'], []]);
});
