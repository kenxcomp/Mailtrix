import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { Secret } from '../domain/secret.ts';
import { usage } from './args.ts';
import { fitToWidth } from './width.ts';

const MAX_SECRET_BYTES = 64 * 1024;

/** Reads a secret from stdin when asked to, otherwise from a hidden prompt. */
export async function readSecret(fromStdin: boolean, prompt: string, stdinOption: string): Promise<Secret> {
  const value = fromStdin ? await readStdin('the secret', MAX_SECRET_BYTES) : await ask(prompt, { hidden: true, alternative: stdinOption });
  if (value === '') throw usage('the secret is empty');
  return new Secret(value);
}

/** An empty answer means none. */
export async function askOptionalSecret(prompt: string, alternative: string): Promise<Secret | null> {
  const value = await ask(prompt, { hidden: true, alternative });
  return value === '' ? null : new Secret(value);
}

export async function confirm(question: string, yesOption: string): Promise<boolean> {
  return /^y(es)?$/i.test((await ask(`${question} [y/N] `, { hidden: false, alternative: yesOption })).trim());
}

/** All of standard input without one line end. */
export async function readStdin(what: string, maxBytes: number): Promise<string> { return (await readText(what, maxBytes)).replace(/\r?\n$/, ''); }

/** All of standard input. `what` names it in errors, which never repeat it. */
export async function readText(what: string, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw usage(`${what} is too long`);
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw usage(`${what} is not valid UTF-8`);
  }
}

/** Shows `text` and returns what the person types. Both streams must lead to the terminal, so that nobody else can answer, or hide what is asked. */
export async function askAtTerminal(text: string): Promise<string> {
  assertTerminal();
  return ask(fitToWidth(text, process.stderr.columns), { hidden: false, alternative: 'nothing else' });
}

export function assertTerminal(): void {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw usage('this needs a terminal for standard input and standard error; there is no option that skips it');
}

function ask(prompt: string, { hidden, alternative }: { hidden: boolean; alternative: string }): Promise<string> {
  if (!process.stdin.isTTY) throw usage(`this needs a terminal, or ${alternative}`);
  // readline echoes to its output stream, so a hidden answer goes nowhere.
  const output = hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stderr;
  const lines = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  // Only now: creating the interface turns off the terminal's own echo.
  process.stderr.write(prompt);
  return new Promise<string>((resolve, reject) => {
    lines.once('line', resolve);
    lines.once('close', () => reject(usage('cancelled')));
  }).finally(() => {
    lines.close();
    if (hidden) process.stderr.write('\n');
  });
}
