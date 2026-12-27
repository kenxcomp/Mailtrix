import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOL_SCHEMAS } from '../../src/domain/contracts/schemas.ts';
import { WRITE_TOOL_NAMES } from '../../src/domain/contracts/write-schemas.ts';
import { hub } from './hub-harness.ts';
import { bounded, outgoing } from './write-harness.ts';
import { writeMcp } from './write-mcp-harness.ts';

test('MCP-09 exposes Markdown draft fields and denies local paths and instruction or schedule tools', bounded, async (t) => {
  const r = await hub(t);
  const client = await writeMcp(t, r.home);
  const tools = (await client.client.listTools()).tools;
  assert.deepEqual(tools.map(({ name }) => name).sort(), [...Object.keys(TOOL_SCHEMAS), ...WRITE_TOOL_NAMES].sort());
  const input = { account_id: r.account.id, kind: 'new', to: outgoing.to, body: '**Agent Markdown**', body_format: 'markdown' } as const;
  const draft = await client.call('create_draft', input);
  for (const denied of [{ ...input, files: ['/never/read'] }, { ...input, attach: '/never/read' }, { ...input, attach_original: [1] }]) {
    const result = await client.raw('create_draft', denied);
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /invalid|unexpected|unrecognized/i);
  }
  assert.deepEqual([draft.body_format, draft.attachments_state, draft.attachments_error, draft.attachments], ['markdown', 'none', null, []]);
  assert.equal((await client.call('get_draft', { draft_id: draft.id })).body_format, 'markdown');
  assert.equal((await client.call('list_drafts', {})).drafts.find(({ id }) => id === draft.id)?.body_format, 'markdown');
});
