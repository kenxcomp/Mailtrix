import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestTools } from '../../src/app/request-tools.ts';
import { unwrap } from '../../src/content/boundary.ts';
import type { WrappedText } from '../../src/domain/text.ts';
import type { WriteToolInput } from '../../src/domain/contracts/write-schemas.ts';
import { openRequestWriter } from '../../src/storage/request-writer.ts';
import { hubHome } from './hub-support.ts';

test('an agent can ask for Markdown and for attachments of the original, but adds no file and settles nothing', (t) => {
  const f = hubHome(t);
  f.db.exec("UPDATE accounts SET write_policy = 'drafts_only'");
  const message = f.mail({ subject: 'Files' });
  for (const [position, name] of ['a.pdf', 'b.pdf'].entries()) f.db.prepare('INSERT INTO attachments (message_id, position, filename, mime_type, size) VALUES (?, ?, ?, ?, 3)').run(message, position, name, 'application/pdf');
  const agent = openRequestWriter(f.home);
  t.after(() => agent.close());
  const tools = createRequestTools(agent, { clock: f.clock });
  const forward = { account_id: 'a', kind: 'forward' as const, message_id: String(message), to: ['bob@corp.test'] } satisfies WriteToolInput<'create_draft'>;

  const rich = tools.create_draft({ account_id: 'a', kind: 'new', to: ['bob@corp.test'], subject: 's', body: 'A **b** <script>x</script>', body_format: 'markdown' });
  assert.deepEqual([rich.body_format, rich.attachments_state, rich.attachments], ['markdown', 'none', []]);
  assert.match(unwrap(rich.body as WrappedText), /^A b/);
  const wanted = tools.create_draft({ ...forward, body: 'see', attach_original: [2] });
  assert.deepEqual([wanted.attachments_state, wanted.attachments_error, wanted.attachments, wanted.state], ['wanted', null, [], 'ready']);
  assert.throws(() => tools.send_draft({ draft_id: wanted.id }), { code: 'conflict' });
  assert.throws(() => tools.create_draft({ ...forward, attach_original: [3] }), { code: 'invalid_input' });
  assert.throws(() => tools.create_draft({ ...forward, kind: 'reply', body: 'x', attach_original: 'all' }), { code: 'invalid_input' });

  const row = (change: Record<string, string>) => {
    const columns = f.db.prepare("SELECT name FROM pragma_table_info('drafts')").all().map(({ name }) => String(name));
    agent.exec(`INSERT INTO drafts (${columns.join()}) SELECT ${columns.map((name) => change[name] ?? name).join()} FROM drafts WHERE id = '${wanted.id}'`);
  };
  const id = "'00000000-0000-4000-8000-000000000000'";
  for (const change of [{ attachments_state: "'ready'" }, { attachments_state: "'failed'" }, { attachments_error: "'timeout'" }, { kind: "'reply'" }]) assert.throws(() => row({ id, ...change }), JSON.stringify(change));
  assert.throws(() => agent.exec(`INSERT INTO attachment_files (account_id, sha256, filename, mime_type, size, origin, created_at) VALUES ('a', '${'0'.repeat(64)}', 'x', 'text/plain', 1, 'file', 0)`));
  assert.throws(() => agent.exec("UPDATE drafts SET attachments_state = 'none'"));
  row({ id });
});
