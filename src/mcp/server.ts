import { notImplemented } from '../domain/errors.ts';

/** Serves MCP over stdio until the client disconnects. The module graph from here has no Keychain, IMAP or LLM code. */
export async function runMcpServer(_options: { home: string; accounts?: string[] }): Promise<void> { return notImplemented('runMcpServer'); }
