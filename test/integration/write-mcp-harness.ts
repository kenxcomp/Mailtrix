import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WRITE_TOOL_SCHEMAS, type WriteToolInput, type WriteToolName, type WriteToolResult } from '../../src/domain/contracts/write-schemas.ts';
import { CLI_ENTRY, childEnv, type CliEnv } from '../support/system.ts';

export function isolatedEnv(home: string): CliEnv {
  return {
    MAILTRIX_HOME: home, MAILTRIX_KEYCHAIN: join(dirname(home), 'unavailable.keychain-db'),
    MAILTRIX_NOTIFIER: `file:${join(dirname(home), 'notices.jsonl')}`,
    MAILTRIX_LAUNCH_AGENTS_DIR: join(dirname(home), 'LaunchAgents'),
    MAILTRIX_KENOTEX_DIR: join(dirname(home), 'Kenotex'),
  };
}

export async function writeMcp(t: TestContext, home: string, accounts: string[] = [], preload?: string) {
  const client = new Client({ name: 'write-acceptance', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []), CLI_ENTRY, 'mcp', '--write-requests', ...accounts.flatMap((id) => ['--account', id])],
    env: childEnv(isolatedEnv(home)), stderr: 'pipe',
  });
  t.after(async () => { await client.close(); await transport.close(); });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  try {
    await client.connect(transport, { timeout: 5000 });
  } catch (error) {
    assert.fail(`MCP --write-requests did not start: ${stderr || String(error)}`);
  }
  const raw = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
  async function call<T extends WriteToolName>(name: T, args: WriteToolInput<T>): Promise<WriteToolResult<T>> {
    const reply = await raw(name, args);
    assert.equal(reply.isError ?? false, false, JSON.stringify(reply.content));
    assert.ok(Array.isArray(reply.content));
    const item = reply.content[0];
    assert.equal(item?.type, 'text');
    return WRITE_TOOL_SCHEMAS[name].result.parse(JSON.parse(item!.text)) as WriteToolResult<T>;
  }
  return { client, raw, call };
}
