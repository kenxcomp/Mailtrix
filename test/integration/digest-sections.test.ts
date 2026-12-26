import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createQueries } from '../../src/app/queries.ts';
import { openDatabase } from '../../src/storage/database.ts';
import { runCli, tempDir, type CliEnv } from '../support/system.ts';
import { bounded, cycle, rig } from './harness.ts';
import { mcp } from './mcp-client.ts';

function env(t: Parameters<typeof tempDir>[0], home: string): CliEnv {
  const root = tempDir(t);
  return { MAILTRIX_HOME: home, MAILTRIX_KEYCHAIN: join(root, 'absent.keychain-db'),
    MAILTRIX_LAUNCH_AGENTS_DIR: join(root, 'agents'), MAILTRIX_NOTIFIER: 'none' };
}

test('DIG-02 manual sections override rules, and old digest and subscription rows resolve current sections', bounded, async (t) => {
  const r = await rig(t);
  for (const id of ['z', 'a', 'empty']) r.services.sections.add({ id, title: id.toUpperCase(), position: 7 });
  assert.throws(() => r.services.sections.add({ id: 'a', title: 'duplicate' }), { code: 'conflict' });
  assert.throws(() => r.services.sections.add({ id: 'none', title: 'reserved' }), { code: 'invalid_input' });
  assert.throws(() => r.services.sections.rename('missing', 'Missing'), { code: 'not_found' });
  assert.throws(() => r.services.sections.assign('99999', 'a'), { code: 'not_found' });
  assert.throws(() => r.services.rules.add({ name: 'bad', match: { is_bulk: true }, action: { digest_section: 'missing' } }), { code: 'invalid_input' });
  const engine = await r.engine();
  for (const name of ['one', 'two', 'three']) {
    r.append(name, { headers: [`List-Id: ${name} <${name}.example.test>`] });
    await r.clock.advance(1000);
  }
  r.append('ordinary');
  await cycle(engine);
  const db = openDatabase(r.home, 'readonly');
  t.after(() => db.close());
  const query = createQueries(db, { clock: r.clock });
  const all = () => query.list_subscriptions({}).subscriptions;
  const sub = (name: string) => all().find(({ list_key }) => list_key.includes(name + '.example.test'))!;
  assert.equal(all().length, 3);
  assert.ok(all().every(({ section }) => section === null));
  const rule = r.services.rules.add({ name: 'old list mail', match: { is_bulk: true }, action: { digest_section: 'z' } });
  r.services.sections.assign(sub('one').id, 'a');
  assert.throws(() => r.services.sections.assign(sub('one').id, 'missing'), { code: 'not_found' });
  r.services.sections.rename('a', 'A <literal>');
  assert.deepEqual(query.list_digest_sections({}).sections.map(({ id, subscription_count }) => [id, subscription_count]), [['a', 1], ['empty', 0], ['z', 2]]);
  const dated = query.get_digest({}).subscriptions;
  assert.deepEqual(dated.map(({ section }) => section?.id), ['a', 'z', 'z']);
  for (const item of dated) assert.deepEqual(item.section, all().find(({ id }) => id === item.id)?.section);
  assert.deepEqual(sub('one').section, { id: 'a', title: 'A <literal>' });
  assert.equal(query.get_digest({ section: 'a' }).subscriptions.length, 1);
  assert.throws(() => query.list_subscriptions({ section: 'missing' }), { code: 'not_found' });
  assert.throws(() => r.services.sections.remove('z'), { code: 'conflict' });
  r.services.sections.remove('a');
  assert.equal(sub('one').section?.id, 'z');
  r.services.rules.remove(rule);
  r.services.sections.remove('z');
  assert.equal(query.list_subscriptions({ section: 'none' }).subscriptions.length, 3);
});

test('DIG-03 MCP and CLI section counts, filters and cursor pages respect account scope', bounded, async (t) => {
  const r = await rig(t);
  await r.services.accounts.add({ ...r.account, id: 'second' }, r.password);
  r.services.sections.add({ id: 'reading', title: 'Reading' });
  r.services.sections.add({ id: 'empty', title: 'Empty' });
  r.services.rules.add({ name: 'section', match: { keywords_any: ['in reading'] }, action: { digest_section: 'reading' } });
  for (const [name, subject] of [['old', 'in reading old'], ['middle', 'in reading middle'], ['new', 'unsorted newest']]) {
    r.append(subject!, { headers: [`List-Id: <${name}.example.test>`] });
    await r.clock.advance(1000);
  }
  await cycle(await r.engine());
  const environment = env(t, r.home);
  const client = await mcp(t, environment, ['primary']);
  const catalog = await client.call('list_digest_sections', {});
  assert.deepEqual(catalog.sections.map(({ id, subscription_count, unread_count }) => [id, subscription_count, unread_count]), [
    ['reading', 2, 2], ['empty', 0, 0],
  ]);
  assert.deepEqual(catalog.unsorted, { subscription_count: 1, unread_count: 1 });
  const first = await client.call('list_subscriptions', { section: 'reading', limit: 1 });
  assert.equal(first.subscriptions.length, 1);
  assert.match(first.subscriptions[0]!.list_key, /middle\.example/);
  assert.ok(first.next_cursor);
  const second = await client.call('list_subscriptions', { section: 'reading', limit: 1, cursor: first.next_cursor });
  assert.equal(second.subscriptions.length, 1);
  assert.match(second.subscriptions[0]!.list_key, /old\.example/);
  assert.equal(second.next_cursor, null);
  assert.equal((await client.raw('list_digest_sections', { account_id: 'second' })).failed, true);
  async function cli(args: string[]) {
    const result = await runCli(environment, [...args, '--json'], { timeoutMs: 5000 });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(await cli(['section', 'list']), await (await mcp(t, environment)).call('list_digest_sections', {}));
  assert.deepEqual(await cli(['subscriptions', '--account', 'primary', '--section', 'reading', '--limit', '1']), first);
  assert.deepEqual(await cli(['subscriptions', '--account', 'primary', '--section', 'reading', '--limit', '1', '--cursor', first.next_cursor]), second);
  const date = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(r.clock.now());
  assert.deepEqual(await cli(['digest', '--account', 'primary', '--section', 'reading', '--date', date]),
    await client.call('get_digest', { date, section: 'reading' }));
});
