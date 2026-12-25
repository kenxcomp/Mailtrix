import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_SCHEMAS, type ToolName, type ToolInput, type ToolResult } from '../../src/domain/contracts/schemas.ts';
import { CLI_ENTRY, childEnv, type CliEnv } from '../support/system.ts';

export async function mcp(t: TestContext, env: CliEnv, accounts: string[] = [], extraArgs: string[] = []) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [...extraArgs, CLI_ENTRY, 'mcp', ...accounts.flatMap((id) => ['--account', id])],
    env: childEnv(env), stderr: 'pipe',
  });
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  t.after(async () => { await client.close(); await transport.close(); });
  const protocolErrors: Error[] = [];
  client.onerror = (error) => { protocolErrors.push(error); };
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  try { await client.connect(transport, { timeout: 5000 }); }
  catch (error) { throw new Error('MCP handshake failed: ' + stderr.trim(), { cause: error }); }
  const raw = async <T extends ToolName>(name: T, args: ToolInput<T>) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    assert.deepEqual(protocolErrors, [], 'stdio must carry only MCP protocol messages');
    assert.ok(Array.isArray(reply.content));
    assert.equal(reply.content.length, 1);
    const result = reply.content[0];
    assert.equal(result?.type, 'text');
    assert.equal(typeof result.text, 'string');
    return { failed: reply.isError === true, text: result.text, data: JSON.parse(result.text) as unknown };
  };
  return {
    client, raw,
    async call<T extends ToolName>(name: T, args: ToolInput<T>): Promise<ToolResult<T>> {
      const reply = await raw(name, args);
      assert.equal(reply.failed, false, reply.text);
      return TOOL_SCHEMAS[name].result.parse(reply.data) as ToolResult<T>;
    },
  };
}
