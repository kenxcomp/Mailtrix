import type { DatabaseSync } from 'node:sqlite';
import type { ToolInput, ToolName, ToolResult } from '../domain/contracts/schemas.ts';
import { notImplemented } from '../domain/errors.ts';
import type { Clock } from '../domain/ports.ts';

/** One read transaction per call. Input is validated against TOOL_SCHEMAS (`invalid_input`). */
export type Queries = { [T in ToolName]: (input: ToolInput<T>) => ToolResult<T> };
/** `accounts` limits every query to those ids. Must not import Keychain, IMAP or LLM code. */
export function createQueries(_db: DatabaseSync, _options: { accounts?: string[]; clock: Clock }): Queries {
  return notImplemented('createQueries');
}
