import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOME_FILES } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';
import { readInstructionFile } from '../instructions/file.ts';
import { usage } from './args.ts';

/**
 * Lets the user change a text in their own editor, on a private copy. `store` gets the new text and is not called for an
 * unchanged one: then the answer is null. If it is not stored, the copy stays, because it may hold work.
 */
export async function editText<T>(text: string, env: NodeJS.ProcessEnv, stdout: 'inherit' | 'stderr', store: (edited: string) => Promise<T>): Promise<T | null> {
  const folder = mkdtempSync(join(tmpdir(), 'mailtrix-edit-'));
  const path = join(folder, HOME_FILES.instructions);
  const discard = () => rmSync(folder, { recursive: true, force: true });
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  const failure = await openEditor(path, env, stdout);
  const copy = readInstructionFile(folder);
  if ('text' in copy && copy.text === text) {
    discard();
    if (failure !== null) throw usage(failure);
    return null;
  }
  try {
    if (failure !== null) throw usage(failure);
    if ('problem' in copy) throw usage(`the edited text cannot be used (${copy.problem})`);
    const stored = await store(copy.text);
    discard();
    return stored;
  } catch (error) {
    if (!(error instanceof MailtrixError)) throw error;
    throw new MailtrixError(error.code, `${error.safeMessage}; nothing was stored, and your copy is ${path}`);
  }
}

/** Why the editor did not end well, or null. */
function openEditor(path: string, env: NodeJS.ProcessEnv, stdout: 'inherit' | 'stderr'): Promise<string | null> {
  // No shell reads this, so it can hold options but no quotes.
  const [program = 'vi', ...options] = (env['VISUAL']?.trim() || env['EDITOR']?.trim() || 'vi').split(/\s+/);
  // The terminal sends an interrupt to both. It is for the editor.
  const ignore = () => {};
  process.on('SIGINT', ignore);
  return new Promise<string | null>((resolve) => {
    const child = spawn(program, [...options, path], { stdio: ['inherit', stdout === 'stderr' ? 2 : 'inherit', 'inherit'], env });
    child.once('error', () => resolve('the editor cannot be started; set VISUAL or EDITOR'));
    child.once('close', (code) => resolve(code === 0 ? null : 'the editor ended with an error'));
  }).finally(() => process.off('SIGINT', ignore));
}
