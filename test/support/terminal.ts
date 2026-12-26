/** Runs a program on a pseudo-terminal, driven by `/usr/bin/expect`. */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { childEnv, CLI_ENTRY, eventually, tempDir, type CliEnv } from './system.ts';

export interface TerminalOptions {
  /** These streams are files instead of the terminal. `stdin` is read, the others are written. */
  stdin?: string; stdout?: string; stderr?: string;
  columns?: number;
}
export interface Terminal {
  /** Everything the terminal showed so far, echoed input included. Lines end with `\r\n`. */
  output: () => string;
  /** Waits for output after that of the last match. */
  waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<RegExpExecArray>;
  /** Raw keys: `\r` is Enter, `\x04` ends the input on an empty line, `\x03` interrupts. */
  type: (keys: string) => void;
  /** The exit code, or null after a signal. */
  exit: Promise<number | null>;
}

// The event handler passes the keys on while `expect` waits. `wait` returns {pid id 0 code}, with more words after a signal.
const SCRIPT = `
set timeout -1
set stty_init "rows 40 columns [lindex $argv 0]"
spawn -noecho {*}[lrange $argv 1 end]
fconfigure stdin -blocking 0 -translation binary -encoding utf-8
fileevent stdin readable { set keys [read stdin]; if {$keys ne ""} { send -- $keys } elseif {[eof stdin]} { fileevent stdin readable {} } }
expect { -re {.+} { exp_continue } eof }
set result [wait]
if {[llength $result] > 4} { exit 250 }
exit [lindex $result 3]
`;
const KILLED = 250;

export function openTerminal(t: TestContext, command: readonly string[], env: Record<string, string>, options: TerminalOptions = {}): Terminal {
  const redirects = [options.stdin && '<"$MT_IN"', options.stdout && '>"$MT_OUT"', options.stderr && '2>"$MT_ERR"'].filter(Boolean).join(' ');
  const script = join(tempDir(t, 'mailtrix-expect-'), 'run.exp');
  writeFileSync(script, SCRIPT);
  const child = spawn('/usr/bin/expect', ['-f', script, String(options.columns ?? 100), '/bin/sh', '-c', `exec "$@" ${redirects}`, 'sh', ...command], {
    env: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8', ...env, MT_IN: options.stdin ?? '', MT_OUT: options.stdout ?? '', MT_ERR: options.stderr ?? '' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let shown = '';
  let seen = 0;
  let ended = false;
  child.stdout.setEncoding('utf8').on('data', (text: string) => { shown += text; });
  child.stdin.on('error', () => {});
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => { ended = true; resolve(code === KILLED ? null : code); });
  });
  return {
    output: () => shown, exit,
    type: (keys) => { child.stdin.write(keys); },
    waitFor: async (pattern, timeoutMs = 20_000) => {
      const match = await eventually(() => {
        const found = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).exec(shown.slice(seen));
        if (!found && ended) throw new Error(`the program ended without showing ${pattern}:\n${shown.slice(seen)}`);
        return found;
      }, timeoutMs, `${pattern} on the terminal`);
      seen += match.index + match[0].length;
      return match;
    },
  };
}

export function cliTerminal(t: TestContext, env: CliEnv, args: readonly string[], options: TerminalOptions = {}): Terminal {
  return openTerminal(t, [process.execPath, CLI_ENTRY, ...args], childEnv(env), options);
}
