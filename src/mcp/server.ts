import type { DatabaseSync } from 'node:sqlite';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { toSafeResult } from '../app/error-result.ts';
import { createQueries } from '../app/queries.ts';
import { createRequestTools } from '../app/request-tools.ts';
import { packageVersion } from '../app/version.ts';
import { systemClock } from '../domain/clock.ts';
import type { Clock } from '../domain/ports.ts';
import { TOOL_NAMES, TOOL_SCHEMAS, type ToolName } from '../domain/contracts/schemas.ts';
import { READING_WRITE_TOOLS, WRITE_TOOL_NAMES, WRITE_TOOL_SCHEMAS, type WriteToolName } from '../domain/contracts/write-schemas.ts';
import { denyChats } from '../storage/chat-guard.ts';
import { openDatabase } from '../storage/database.ts';
import { openRequestWriter } from '../storage/request-writer.ts';
import { REQUEST_INSTRUCTIONS, SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS, WRITE_TOOL_DESCRIPTIONS } from './tools.ts';

/** The answer to a call whose input is still unchecked. The tool validates it. */
type Tools = Record<string, (input: never) => unknown>;

/**
 * Serves MCP over stdio until the client disconnects. The module graph from here has no Keychain, IMAP or LLM code, and
 * nothing that builds a message or carries out a request.
 */
export async function runMcpServer(options: { home: string; accounts?: string[]; /** Serves WRITE_TOOL_SCHEMAS too. */ writeRequests?: boolean }): Promise<void> {
  const opened: DatabaseSync[] = [];
  // Opened by the first call that needs it: a client may start this server before Mailtrix is set up.
  const lazily = (open: (home: string) => DatabaseSync, create: (db: DatabaseSync, scope: { clock: Clock; accounts?: string[] }) => object): () => Tools => {
    let tools: Tools | undefined;
    return () => {
      if (tools) return tools;
      const db = open(options.home);
      opened.push(db);
      return tools = create(db, { clock: systemClock, ...(options.accounts ? { accounts: options.accounts } : {}) }) as Tools;
    };
  };
  const queries = lazily((home) => denyChats(openDatabase(home, 'readonly')), createQueries);
  const requests = lazily(openRequestWriter, createRequestTools);
  const served = new Map<string, () => Tools>([...TOOL_NAMES.map((name) => [name, queries] as const), ...(options.writeRequests ? WRITE_TOOL_NAMES.map((name) => [name, requests] as const) : [])]);

  // The low-level server, because McpServer would answer invalid input itself, in another format.
  const server = new Server({ name: 'mailtrix', version: packageVersion() }, { capabilities: { tools: {} }, instructions: options.writeRequests ? REQUEST_INSTRUCTIONS : SERVER_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...TOOL_NAMES.map(describeTool), ...(options.writeRequests ? WRITE_TOOL_NAMES.map(describeWriteTool) : [])] }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const tools = served.get(params.name);
    if (!tools) throw new McpError(ErrorCode.InvalidParams, 'unknown tool');
    try {
      return answer(tools()[params.name]!((params.arguments ?? {}) as never));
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
    for (const db of opened) db.close();
  }
}

function describeTool(name: ToolName): Tool {
  return {
    name, description: TOOL_DESCRIPTIONS[name], inputSchema: z.toJSONSchema(TOOL_SCHEMAS[name].input) as Tool['inputSchema'],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

function describeWriteTool(name: WriteToolName): Tool {
  const reads = (READING_WRITE_TOOLS as readonly WriteToolName[]).includes(name);
  return {
    name, description: WRITE_TOOL_DESCRIPTIONS[name], inputSchema: z.toJSONSchema(WRITE_TOOL_SCHEMAS[name].input) as Tool['inputSchema'],
    // Not destructive, because none of them carries anything out: the user does, after reading a preview.
    annotations: { readOnlyHint: reads, destructiveHint: false, idempotentHint: name !== 'create_draft', openWorldHint: false },
  };
}

function answer(value: unknown): CallToolResult { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
