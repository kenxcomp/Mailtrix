import type { DatabaseSync } from 'node:sqlite';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { toSafeResult } from '../app/error-result.ts';
import { createQueries, type Queries } from '../app/queries.ts';
import { packageVersion } from '../app/version.ts';
import { systemClock } from '../domain/clock.ts';
import { TOOL_NAMES, TOOL_SCHEMAS, type ToolName } from '../domain/contracts/schemas.ts';
import { notImplemented } from '../domain/errors.ts';
import { openDatabase } from '../storage/database.ts';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from './tools.ts';

/** Serves MCP over stdio until the client disconnects. The module graph from here has no Keychain, IMAP or LLM code. */
export async function runMcpServer(options: { home: string; accounts?: string[]; /** Serves WRITE_TOOL_SCHEMAS too. */ writeRequests?: boolean }): Promise<void> {
  if (options.writeRequests) notImplemented('mcp --write-requests');
  let db: DatabaseSync | null = null;
  let queries: Queries | null = null;
  // Opened by the first call that needs it: a client may start this server before Mailtrix is set up.
  const open = (): Queries => {
    db ??= openDatabase(options.home, 'readonly');
    return queries ??= createQueries(db, { clock: systemClock, ...(options.accounts ? { accounts: options.accounts } : {}) });
  };

  // The low-level server, because McpServer would answer invalid input itself, in another format.
  const server = new Server({ name: 'mailtrix', version: packageVersion() }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOL_NAMES.map(describeTool) }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const name = TOOL_NAMES.find((tool) => tool === params.name);
    if (!name) throw new McpError(ErrorCode.InvalidParams, 'unknown tool');
    try {
      return answer(call(open(), name, params.arguments ?? {}));
    } catch (error) {
      return { ...answer({ error: toSafeResult(error) }), isError: true };
    }
  });

  const disconnected = new Promise<void>((resolve) => {
    process.stdin.once('end', resolve).once('close', resolve).once('error', () => resolve());
    process.stdout.once('error', () => resolve());
    server.onclose = resolve;
  });
  try {
    await server.connect(new StdioServerTransport());
    await disconnected;
    // Requests that arrived together with the end of the input still get their answer.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    await server.close();
    (db as DatabaseSync | null)?.close();
  }
}

function describeTool(name: ToolName): Tool {
  return {
    name, description: TOOL_DESCRIPTIONS[name], inputSchema: z.toJSONSchema(TOOL_SCHEMAS[name].input) as Tool['inputSchema'],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

/** The input is still unchecked here. The query validates it. */
function call(queries: Queries, name: ToolName, input: unknown): unknown {
  return (queries[name] as (input: unknown) => unknown)(input);
}

function answer(value: unknown): CallToolResult { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
