import { toSafeResult } from '../app/error-result.ts';
import { packageVersion } from '../app/version.ts';
import { CLI_USAGE } from '../domain/contracts/cli.ts';
import { Args, usage } from './args.ts';
import { accountCommands } from './commands/account.ts';
import { accountWriteCommands } from './commands/account-writes.ts';
import { approvalCommands } from './commands/approval.ts';
import { channelCommands } from './commands/channel.ts';
import { chatCommands } from './commands/chat.ts';
import { daemonCommands } from './commands/daemon.ts';
import { doctorCommand } from './commands/doctor.ts';
import { draftCommands } from './commands/draft.ts';
import { instructionCommands } from './commands/instructions.ts';
import { kenotexCommands } from './commands/kenotex.ts';
import { llmCommands } from './commands/llm.ts';
import { readCommands } from './commands/read.ts';
import { rulebookCommands } from './commands/rulebook.ts';
import { scheduleCommands } from './commands/schedule.ts';
import { sectionCommands } from './commands/section.ts';
import { CommandContext, type Command } from './context.ts';
import { exitCodeOf } from './exit-code.ts';

const COMMANDS: Readonly<Record<string, Command>> = {
  ...accountCommands, ...llmCommands, ...rulebookCommands, ...channelCommands, ...sectionCommands, ...readCommands, ...daemonCommands,
  ...accountWriteCommands, ...draftCommands, ...approvalCommands, ...kenotexCommands, ...instructionCommands, ...scheduleCommands, ...chatCommands, doctor: doctorCommand,
};
const LONGEST_NAME = 3;

export async function runCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (argv.length === 0) { process.stderr.write(CLI_USAGE); return 2; }
  if (['help', '--help', '-h'].includes(argv[0]!) || argv.at(-1) === '--help') { process.stdout.write(CLI_USAGE); return 0; }
  if (argv[0] === '--version') { process.stdout.write(`${packageVersion()}\n`); return 0; }

  const beforeSeparator = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const context = new CommandContext(env, beforeSeparator.includes('--json'));
  try {
    const { command, rest } = find(argv);
    const options = { ...command.options, ...(command.json === false ? {} : { json: { type: 'boolean' as const } }) };
    return (await command.run(context, new Args(rest, options, command.positionals))) ?? 0;
  } catch (error) {
    const { code, message } = toSafeResult(error);
    // Before it is serialized: a secret that looks like a key or the code must not change the form of the answer.
    const safe = { code, message: context.redactor.redact(message) };
    process.stderr.write(`${context.json ? JSON.stringify({ error: safe }) : `error: ${safe.code}: ${safe.message}`}\n`);
    return exitCodeOf(error);
  }
}

function find(argv: string[]): { command: Command; rest: string[] } {
  for (let words = LONGEST_NAME; words > 0; words -= 1) {
    const name = argv.slice(0, words).join(' ');
    if (Object.hasOwn(COMMANDS, name)) return { command: COMMANDS[name]!, rest: argv.slice(words) };
  }
  throw usage('unknown command; see mailtrix --help');
}
