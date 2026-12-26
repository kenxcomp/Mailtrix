import type { Clock, FeedProviderAdapter, HttpTransport } from '../../domain/ports.ts';
import { createApiClient, type ApiDeps } from '../api-client.ts';
import { GRAPH } from './errors.ts';
import { readId } from './folders.ts';
import { createGraphSession } from './session.ts';

/** `Mail.Read` does not reveal the address. The id of the inbox folder is constant and names the mailbox instead. */
export function readInboxId(deps: ApiDeps): Promise<string> { return readId(createApiClient(GRAPH, deps), 'inbox'); }

export function createGraphAdapter({ http, clock, timeoutMs }: { http: HttpTransport; clock: Clock; timeoutMs: number }): FeedProviderAdapter {
  return { kind: 'outlook', connect: (_account, tokens, signal) => createGraphSession({ http, clock, tokens, signal, timeoutMs }) };
}
