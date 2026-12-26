import { spawn } from 'node:child_process';
import type { LoginPrompt } from '../app/login.ts';
import { time } from './format.ts';

export interface PromptOutput {
  /** Gets one line. */
  write(line: string): void;
  /** Null: the user opens the address. */
  open: ((url: string) => void) | null;
}

/** Shows what the user has to do. What must be copied is a line of its own. */
export function showLogin(prompt: LoginPrompt, { write, open }: PromptOutput): void {
  if (prompt.kind === 'url') {
    write(open ? 'Your browser opens for the login. If it does not, open this address on this computer:' : 'Open this address in a browser on this computer:');
    write(prompt.url);
    open?.(prompt.url);
    return;
  }
  write('Open this page on any device:');
  write(prompt.verificationUri);
  write(`Enter this code there, until ${time(prompt.expiresAt.getTime())}:`);
  write(prompt.userCode);
}

/** The address holds no secret. When the browser does not start, the printed address is still there. */
export function openBrowser(url: string): void {
  spawn('/usr/bin/open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
