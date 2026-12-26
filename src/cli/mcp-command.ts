import { toSafeResult } from '../app/error-result.ts';
import { assertSafeHome, resolveHome } from '../app/paths.ts';
import { runMcpServer } from '../mcp/server.ts';
import { Args } from './args.ts';
import { exitCodeOf } from './exit-code.ts';

/** `mailtrix mcp`. Must not import anything that reaches Keychain, IMAP or LLM code. stdout belongs to the protocol. */
export async function mcpCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const args = new Args(argv, { account: { type: 'string', multiple: true }, 'write-requests': { type: 'boolean' } });
    const accounts = args.list('account');
    const home = resolveHome(env);
    assertSafeHome(home);
    await runMcpServer({ home, ...(accounts ? { accounts } : {}), writeRequests: args.flag('write-requests') });
    return 0;
  } catch (error) {
    const safe = toSafeResult(error);
    process.stderr.write(`error: ${safe.code}: ${safe.message}\n`);
    return exitCodeOf(error);
  }
}
