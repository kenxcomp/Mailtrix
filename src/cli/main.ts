#!/usr/bin/env node
/** Loads commands dynamically, so `mcp` never imports Keychain, IMAP or LLM code. */
const args = process.argv.slice(2);

// The message of an unknown error can carry data. Its name and the code positions cannot.
process.on('uncaughtException', (error: unknown) => {
  const { name, stack } = error instanceof Error ? error : { name: 'unknown', stack: '' };
  const frames = (stack ?? '').split('\n').filter((line) => /^ {4}at [^()]*\(?(file:\/\/|node:)[^()\s]+:\d+:\d+\)?$/.test(line));
  process.stderr.write(`${[`error: internal_error: unexpected error (${name})`, ...frames].join('\n')}\n`);
  process.exit(1);
});
// A reader such as `head` may close the pipe early.
process.stdout.on('error', () => {});

if (args[0] === 'mcp') {
  const { mcpCommand } = await import('./mcp-command.ts');
  process.exitCode = await mcpCommand(args.slice(1), process.env);
} else {
  const { runCommand } = await import('./run.ts');
  process.exitCode = await runCommand(args, process.env);
}
export {};
