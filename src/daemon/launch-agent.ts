import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ENV, LAUNCH_AGENT_LABEL } from '../domain/contracts/settings.ts';
import { MailtrixError } from '../domain/errors.ts';

const run = promisify(execFile);
const COMMAND_TIMEOUT_MS = 10_000;
const MIN_NODE_MAJOR = 26;
/** Passed on to the daemon when set. All of them hold paths or modes, never secrets. */
const PASSED_ON = [ENV.home, ENV.keychain, ENV.notifier, ENV.kenotexDir];

export function launchAgentPath(env: NodeJS.ProcessEnv): string {
  return join(resolve(env[ENV.launchAgentsDir] || join(homedir(), 'Library', 'LaunchAgents')), `${LAUNCH_AGENT_LABEL}.plist`);
}

/** Writes the LaunchAgent and starts it. With a custom directory it only writes the file. */
export async function installLaunchAgent(env: NodeJS.ProcessEnv, home: string): Promise<string> {
  const node = nodeOnPath(env);
  if (!(await nodeWorks(node))) throw new MailtrixError('invalid_input', `the node command on PATH does not work or is older than version ${MIN_NODE_MAJOR}`);
  const path = launchAgentPath(env);
  mkdirSync(join(path, '..'), { recursive: true });
  // Replaced in one step, so launchd never reads half a file.
  writeFileSync(`${path}.tmp`, renderPlist({ node, entry: cliEntry(), home, env }), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  if (!env[ENV.launchAgentsDir]) {
    await launchctl('bootout', `${domain()}/${LAUNCH_AGENT_LABEL}`).catch(() => { /* It was not loaded. */ });
    await launchctl('bootstrap', domain(), path).catch(() => {
      throw new MailtrixError('conflict', 'the LaunchAgent was written, but launchctl refused to start it');
    });
  }
  return path;
}

/** False when nothing was installed. */
export async function uninstallLaunchAgent(env: NodeJS.ProcessEnv): Promise<boolean> {
  const path = launchAgentPath(env);
  const installed = existsSync(path);
  if (!env[ENV.launchAgentsDir]) await launchctl('bootout', `${domain()}/${LAUNCH_AGENT_LABEL}`).catch(() => { /* It was not loaded. */ });
  rmSync(path, { force: true });
  return installed;
}

/** The `node` path in the installed file, or null when nothing is installed or the file is not ours. */
export function installedNode(env: NodeJS.ProcessEnv): string | null {
  const path = launchAgentPath(env);
  if (!existsSync(path)) return null;
  const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(readFileSync(path, 'utf8'))?.[1];
  return program === undefined ? null : program.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

export async function nodeWorks(path: string): Promise<boolean> {
  try {
    const { stdout } = await run(path, ['--version'], { timeout: COMMAND_TIMEOUT_MS, env: {} });
    return Number(/^v(\d+)\./.exec(stdout)?.[1]) >= MIN_NODE_MAJOR;
  } catch {
    return false;
  }
}

/** As found on PATH and not resolved further: package managers replace the versioned target on every update. */
export function nodeOnPath(env: NodeJS.ProcessEnv): string {
  for (const directory of (env['PATH'] ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, 'node');
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Not in this directory. */ }
  }
  return process.execPath;
}

export function renderPlist({ node, entry, home, env }: { node: string; entry: string; home: string; env: NodeJS.ProcessEnv }): string {
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const string = (text: string) => `<string>${escape(text)}</string>`;
  const log = join(home, 'daemon.log');
  const variables = PASSED_ON.filter((name) => env[name]).map((name) => {
    const value = env[name]!;
    return `    <key>${name}</key>\n    ${string(name === ENV.notifier ? value : resolve(value))}\n`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${[node, entry, 'daemon', 'run'].map(string).join('\n    ')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables.join('')}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>Umask</key>
  <integer>${0o077}</integer>
  <key>StandardOutPath</key>
  ${string(log)}
  <key>StandardErrorPath</key>
  ${string(log)}
</dict>
</plist>
`;
}

/** The CLI file next to this module: `.ts` from the sources, `.js` from the build. */
function cliEntry(): string { return fileURLToPath(new URL(`../cli/main${extname(import.meta.url)}`, import.meta.url)); }
function domain(): string { return `gui/${process.getuid?.() ?? 0}`; }
async function launchctl(...args: string[]): Promise<void> { await run('/bin/launchctl', args, { timeout: COMMAND_TIMEOUT_MS }); }
